"""Joystick v2 — Scalper: maker-only скальпинг бинарных опционов Polymarket.

Отличия от v1 (Sniper):
- Работает с момента START_AFTER до STOP_BEFORE (в середине сессии, не только в конце)
- Множество round-trips за сессию (buy → sell → buy ...)
- Использует 2 прогноза параллельно: P_session (финальный исход) и P_short (ближайшее движение)
- Только maker ордера (fee = 0)
- Позиционный трекинг, take-profit / stop-loss / signal reversal
- Адаптивный горизонт предсказания Δt в зависимости от текущей волатильности

Полная спецификация в JOYSTICK_V2_SCALPER.md
"""

import asyncio
import json
import logging
import math
import os
import time
from collections import deque
from dataclasses import dataclass, asdict, field
from typing import Optional

from bot.joystick import norm_cdf  # reuse A&S approximation

logger = logging.getLogger("scalper_15m")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_FILE = os.path.join(BASE_DIR, "data", "scalper_15m_state.json")
CONFIG_FILE = os.path.join(BASE_DIR, "data", "scalper_15m_config.json")
TRADES_FILE = os.path.join(BASE_DIR, "data", "scalper_15m_trades.json")
CMD_FILE = os.path.join(BASE_DIR, "data", "scalper_15m_cmd.json")


# ============================================================
# EWMA with momentum (tracks recent returns)
# ============================================================
class EWMAWithMomentum:
    def __init__(self, lambda_: float = 0.94, min_samples: int = 60, mom_window: int = 5):
        self.lambda_ = lambda_
        self.variance: Optional[float] = None
        self.last_price: Optional[float] = None
        self.n_samples: int = 0
        self.min_samples = min_samples
        self.recent_returns: deque = deque(maxlen=mom_window)

    def update(self, price: float):
        if self.last_price is None or price <= 0:
            self.last_price = price
            return
        try:
            r = math.log(price / self.last_price)
        except (ValueError, ZeroDivisionError):
            return
        self.last_price = price
        self.n_samples += 1
        self.recent_returns.append(r)
        if self.variance is None:
            self.variance = r * r
        else:
            self.variance = self.lambda_ * self.variance + (1 - self.lambda_) * r * r

    def get_sigma(self) -> Optional[float]:
        if self.variance is None or self.n_samples < self.min_samples:
            return None
        return math.sqrt(self.variance)

    def get_sigma_annualized(self) -> Optional[float]:
        s = self.get_sigma()
        if s is None:
            return None
        return s * math.sqrt(365.25 * 24 * 3600)

    def momentum(self) -> float:
        if not self.recent_returns:
            return 0.0
        return sum(self.recent_returns)


def adaptive_horizon(sigma_sec: float) -> int:
    """Адаптивный Δt в зависимости от волатильности."""
    if sigma_sec is None or sigma_sec <= 0:
        return 8
    sigma_ann = sigma_sec * math.sqrt(365.25 * 24 * 3600)
    if sigma_ann > 0.80:
        return 3
    if sigma_ann > 0.60:
        return 5
    if sigma_ann > 0.40:
        return 8
    if sigma_ann > 0.25:
        return 12
    return 15


# ============================================================
# Config & State
# ============================================================
@dataclass
class Scalper15mConfig:
    enabled: bool = False
    paper_mode: bool = True

    # Honest paper (models real-world friction for apples-to-apples vs live)
    #   honest_paper=True:
    #     - Maker BUY filled with probability paper_maker_fill_prob, else trade
    #       is aborted (same as live: order hangs, market moves, we never open).
    #     - When filled, fill_price = ask (worst case: we got picked off).
    #     - Taker BUY fill_price = ask already (unchanged).
    #     - Fee paper_fee_pct is deducted from pnl on each leg.
    #   honest_paper=False: legacy behavior (maker fills at limit, no fee).
    honest_paper: bool = True
    paper_fee_pct: float = 0.02           # 2% on notional per leg
    paper_maker_fill_prob: float = 0.6    # 60% chance maker BUY actually fills

    # Entry thresholds
    entry_edge: float = 0.05       # min edge to enter
    p_entry: float = 0.70          # min P_short confirming direction

    # Exit thresholds
    exit_profit: float = 0.03      # take-profit at +3%
    stop_loss: float = -0.08       # stop at -8%
    p_exit: float = 0.40           # P_short at which to exit if in profit

    # Maker pricing
    bid_offset: float = 0.01       # buy at mid - 0.01
    ask_offset: float = 0.01       # sell at mid + 0.01

    # Taker (FOK) — immediate-execution path for M15 when spread is tight
    # and price is in the liquid "sweet spot". Polymarket CLOB fee=0 for
    # taker as well, so the only cost is half-spread (ask - mid).
    # Rules (all must be true to use taker; else fallback to maker):
    #   • taker_enabled
    #   • taker_price_min ≤ mid ≤ taker_price_max            (liquidity zone)
    #   • half_spread ≤ taker_max_half_spread                (tight book)
    #   • spread ≤ taker_max_spread                          (sanity)
    #   • edge − half_spread ≥ taker_min_edge_after_cost     (EV positive after cost)
    #   • taker_time_left_min_sec ≤ time_left ≤ taker_time_left_max_sec
    taker_enabled: bool = False
    taker_max_half_spread: float = 0.015
    taker_max_spread: float = 0.030
    taker_min_edge_after_cost: float = 0.04
    taker_price_min: float = 0.30
    taker_price_max: float = 0.70
    taker_time_left_min_sec: int = 120     # no taker in last 2 min (gamma/pin risk)
    taker_time_left_max_sec: int = 720     # no taker before T-12 min (noisy signal)
    taker_on_stop_loss: bool = True        # use taker for stop-loss exits when eligible
    taker_on_reversal: bool = True         # use taker for session-reversal exits when eligible

    # Timing
    start_after: int = 60          # seconds from session start
    stop_before: int = 10           # seconds to end — close everything
    cooldown: int = 15             # min seconds between trades
    max_trades_per_session: int = 6

    # Model
    ewma_lambda: float = 0.94
    obi_weight: float = 0.20
    min_sigma_ann: float = 0.05    # skip if <5% annualized (dead market)
    max_sigma_ann: float = 2.00    # skip if >200% (flash crash)

    # Position — sizing mode: "fixed" (use trade_size) or "kelly" (fractional Kelly)
    sizing_mode: str = "fixed"
    trade_size: int = 5
    kelly_fraction: float = 0.5    # fractional Kelly multiplier (1.0=full, 0.5=half, 0.25=1/4, ...)
    kelly_min_shares: int = 1
    kelly_max_shares: int = 1000
    capital: float = 100.0

    # Market
    market_type: str = "15m"

    # Safety
    max_loss_per_day: float = 20.0
    max_trades_per_day: int = 200

    # VPN
    use_vpn_for_orders: bool = True
    vpn_proxy: str = "socks5h://127.0.0.1:1080"

    # Maker fill verification
    fill_timeout: int = 20         # seconds to wait for maker order to fill
    fill_poll_interval: int = 2    # seconds between status polls

    @classmethod
    def load(cls):
        os.makedirs(os.path.dirname(CONFIG_FILE), exist_ok=True)
        if os.path.exists(CONFIG_FILE):
            try:
                with open(CONFIG_FILE) as f:
                    data = json.load(f)
                return cls(**{k: v for k, v in data.items() if k in cls.__dataclass_fields__})
            except Exception as e:
                logger.error(f"Config load failed: {e}")
        return cls()

    def save(self):
        os.makedirs(os.path.dirname(CONFIG_FILE), exist_ok=True)
        with open(CONFIG_FILE, "w") as f:
            json.dump(asdict(self), f, indent=2)


@dataclass
class Scalper15mState:
    running: bool = False
    enabled: bool = False
    paper_mode: bool = True
    last_heartbeat: float = 0.0

    # Current session
    current_slug: Optional[str] = None
    current_btc: Optional[float] = None
    current_btc_open: Optional[float] = None
    current_up_mid: Optional[float] = None
    current_down_mid: Optional[float] = None
    current_up_bid: Optional[float] = None
    current_up_ask: Optional[float] = None
    current_down_bid: Optional[float] = None
    current_down_ask: Optional[float] = None
    current_spread_up: Optional[float] = None
    current_spread_down: Optional[float] = None
    session_elapsed: int = 0
    time_left: int = 0

    # Entry path diagnostics
    last_entry_type: Optional[str] = None   # "maker" / "taker"
    taker_last_skip_reason: Optional[str] = None
    taker_trades_session: int = 0
    maker_trades_session: int = 0

    # Model outputs
    sigma: Optional[float] = None
    sigma_annualized: Optional[float] = None
    dt: int = 8
    p_session: Optional[float] = None
    p_short: Optional[float] = None
    momentum: float = 0.0

    # Position
    position_side: Optional[str] = None
    position_qty: int = 0
    position_entry_price: Optional[float] = None
    position_current_mid: Optional[float] = None
    position_unrealized_pct: Optional[float] = None
    position_entry_tick: int = 0

    # Pending maker order (awaiting fill)
    # intent: "OPEN" = BUY to open position, "CLOSE" = SELL to close
    pending_order_id: Optional[str] = None
    pending_intent: Optional[str] = None
    pending_token_side: Optional[str] = None     # "Up" / "Down"
    pending_token_id: Optional[str] = None
    pending_price: Optional[float] = None
    pending_qty: int = 0
    pending_submit_ts: float = 0.0
    pending_last_poll_ts: float = 0.0
    pending_size_matched: float = 0.0

    # SELL-submit failure tracking (for "not enough balance" etc.)
    # Used to back off a tight retry loop and to decrement qty until
    # the CLOB accepts the order.
    sell_fail_count: int = 0
    sell_last_fail_ts: float = 0.0
    sell_next_retry_ts: float = 0.0

    # Orphan reconciliation — on-chain shares held on Polymarket that are
    # NOT attributable to any current live trade (left over from failed
    # SELL flows). We sell them via maker-only to free capital.
    orphan_side: Optional[str] = None        # "Up" / "Down"
    orphan_token_id: Optional[str] = None
    orphan_qty: int = 0
    orphan_price: Optional[float] = None
    orphan_order_id: Optional[str] = None
    orphan_submit_ts: float = 0.0
    orphan_last_check_ts: float = 0.0

    # Session stats
    trades_in_session: int = 0
    last_trade_tick: int = -999
    last_action: str = "idle"
    last_action_time: float = 0.0
    vol_regime: str = "OK"

    # Totals
    bank: float = 100.0
    trades_today: int = 0
    pnl_today: float = 0.0
    total_trades: int = 0
    total_pnl: float = 0.0
    wins: int = 0
    losses: int = 0
    skipped: int = 0
    errors: list = field(default_factory=list)

    def save(self):
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        with open(STATE_FILE, "w") as f:
            json.dump(asdict(self), f, indent=2, default=str)


# ============================================================
# Scalper Bot
# ============================================================
class Scalper15mBot:
    def __init__(self, chainlink, poller_5m, poller_15m, finder):
        self.chainlink = chainlink
        self.poller_5m = poller_5m
        self.poller_15m = poller_15m
        self.finder = finder

        self.config = Scalper15mConfig.load()
        self.state = Scalper15mState()
        self.state.bank = self.config.capital

        self.ewma = EWMAWithMomentum(lambda_=self.config.ewma_lambda)
        self._running = False
        self._tracked_slug: Optional[str] = None
        self._session_start_ts: Optional[int] = None

        self._reconcile_from_trades()
        self._reconcile_stale_opens()

    def _reconcile_stale_opens(self):
        """Mark abandoned open/pending trades as finished.

        A 15-minute binary option resolves 15 min after its start timestamp
        (parsed from the slug `btc-updown-15m-<unix_ts>`). If we still have
        a trade row with status=open / pending_fill for a market that
        resolved more than 2 min ago, that position is gone (either the
        operator closed it manually, the market paid out, or the bot died
        mid-SELL). Leave it as `open` and the UI keeps showing a dangling
        row and "PM висит" warnings forever. Instead, rewrite it to
        status=`abandoned` with pnl=null — we don't know which side won
        without market resolution data, so we deliberately DON'T touch
        `bank` (that's already reflected in USDC via Polymarket).
        """
        if not os.path.exists(TRADES_FILE):
            return
        try:
            with open(TRADES_FILE) as f:
                trades = json.load(f)
        except Exception:
            return

        now = time.time()
        changed = 0
        for t in trades:
            st = t.get("status")
            if st not in ("open", "pending_fill"):
                continue
            slug = t.get("slug") or ""
            # slug tail is unix ts of the window start
            window_start = None
            try:
                tail = slug.rsplit("-", 1)[-1]
                if tail.isdigit():
                    window_start = int(tail)
            except Exception:
                pass
            # Consider the window resolved 15 min + 2 min grace after start
            window_age_ok = window_start is not None and (now - window_start) > (15 * 60 + 120)
            # Fallback: by `entered_at` if slug parse failed
            entered_age_ok = (t.get("entered_at") or 0) and (now - t["entered_at"]) > (20 * 60)
            if not (window_age_ok or entered_age_ok):
                continue
            t["status"] = "abandoned"
            t["exit_reason"] = (
                t.get("exit_reason")
                or t.get("sell_error")
                or "abandoned on restart (market resolved)"
            )
            t["exited_at"] = t.get("exited_at") or now
            changed += 1

        if changed:
            try:
                with open(TRADES_FILE, "w") as f:
                    json.dump(trades, f)
                logger.info(
                    f"[SCALPER_15M] Reconciled {changed} stale open trade(s) "
                    f"→ status=abandoned"
                )
            except Exception as e:
                logger.warning(f"[SCALPER_15M] Could not rewrite stale opens: {e}")

    def _reconcile_from_trades(self):
        if not os.path.exists(TRADES_FILE):
            return
        try:
            with open(TRADES_FILE) as f:
                trades = json.load(f)
        except Exception:
            return
        today_start = time.time() - (time.time() % 86400)
        bank = self.config.capital
        total_trades = 0
        total_pnl = 0.0
        wins = 0
        losses = 0
        pnl_today = 0.0
        trades_today = 0
        for t in trades:
            if t.get("status") != "settled" or t.get("pnl") is None:
                continue
            pnl = t["pnl"]
            bank += pnl
            total_pnl += pnl
            total_trades += 1
            if t.get("won"):
                wins += 1
            else:
                losses += 1
            if (t.get("entered_at") or 0) >= today_start:
                pnl_today += pnl
                trades_today += 1
        self.state.bank = round(bank, 4)
        self.state.total_trades = total_trades
        self.state.total_pnl = round(total_pnl, 4)
        self.state.wins = wins
        self.state.losses = losses
        self.state.pnl_today = round(pnl_today, 4)
        self.state.trades_today = trades_today
        logger.info(
            f"[SCALPER_15M] Reconciled from {total_trades} round-trips: "
            f"bank=${bank:.2f} pnl=${total_pnl:+.2f} W/L={wins}/{losses}"
        )

    def reload_config(self):
        new_cfg = Scalper15mConfig.load()
        if new_cfg.ewma_lambda != self.config.ewma_lambda:
            self.ewma = EWMAWithMomentum(lambda_=new_cfg.ewma_lambda)
        self.config = new_cfg
        self.state.enabled = new_cfg.enabled
        self.state.paper_mode = new_cfg.paper_mode

    def _log(self, msg: str):
        self.state.last_action = msg
        self.state.last_action_time = time.time()
        logger.info(f"[SCALPER_15M] {msg}")

    async def _query_onchain_position(self, token_id: str) -> Optional[float]:
        """Fetch the real on-chain size we hold for `token_id` from Polymarket.

        Returns the raw float size (may be fractional) or None if the API failed.
        Used to reconcile `state.position_qty` after a `not enough balance` error
        so we don't waste a dozen retries walking qty down by 1 each time.
        """
        funder = os.getenv("FUNDER") or os.getenv("POLY_FUNDER")
        if not funder or not token_id:
            return None
        url = f"https://data-api.polymarket.com/positions?user={funder}&sizeThreshold=0"
        try:
            import aiohttp
            timeout = aiohttp.ClientTimeout(total=8)
            async with aiohttp.ClientSession(timeout=timeout) as s:
                async with s.get(url) as r:
                    if r.status != 200:
                        return None
                    data = await r.json()
            token_str = str(token_id)
            for p in (data or []):
                if str(p.get("asset") or "") == token_str:
                    sz = p.get("size")
                    if sz is None:
                        continue
                    return float(sz)
            # Asset not present → we hold zero of it on-chain
            return 0.0
        except Exception as e:
            logger.warning(f"[SCALPER_15M] _query_onchain_position failed: {e}")
            return None

    # ---------- Orphan reconciliation ----------
    async def _reconcile_orphans(self, market):
        """Detect on-chain shares NOT attributable to any live trade and
        sell them via maker-only. Runs when idle (no position, no pending
        live order). Throttled to avoid hammering the positions API.
        """
        if self.config.paper_mode:
            return
        if self.state.position_side or self.state.pending_order_id:
            return

        now = time.time()

        # If an orphan SELL is already in-flight, poll it.
        if self.state.orphan_order_id:
            await self._poll_orphan_order()
            return

        # Throttle on-chain balance checks (data-api call)
        if now - self.state.orphan_last_check_ts < 30:
            return
        self.state.orphan_last_check_ts = now

        up_tid = market.get("up_token_id")
        dn_tid = market.get("down_token_id")

        for side, tid, mid in (
            ("Up",   up_tid, self.state.current_up_mid),
            ("Down", dn_tid, self.state.current_down_mid),
        ):
            if not tid:
                continue
            if not mid or mid <= 0 or mid >= 1:
                continue
            qty_real = await self._query_onchain_position(tid)
            if qty_real is None:
                continue
            qty_int = int(math.floor(qty_real))
            if qty_int < 1:
                continue

            # Maker SELL at mid + ask_offset (above current mid so it rests
            # on the book and gets taken when market lifts).
            limit_price = round(min(0.99, mid + self.config.ask_offset), 3)
            if limit_price <= 0 or limit_price >= 1:
                continue

            self._log(
                f"ORPHAN detected: {qty_int} {side} shares on-chain "
                f"(mid=${mid:.3f}) — submitting maker SELL @ ${limit_price:.3f}"
            )
            try:
                from bot.order_executor import submit_order
                res = await submit_order({
                    "side": "SELL",
                    "price": limit_price,
                    "shares": qty_int,
                    "order_type": "maker",
                    "token_id": tid,
                }, self.config)
                oid = (res or {}).get("order_id")
                if not oid:
                    self._log(f"ORPHAN SELL submit failed: {str(res)[:200]}")
                    return
                self.state.orphan_side = side
                self.state.orphan_token_id = tid
                self.state.orphan_qty = qty_int
                self.state.orphan_price = limit_price
                self.state.orphan_order_id = oid
                self.state.orphan_submit_ts = now
                self.state.save()
                self._log(f"ORPHAN SELL submitted id={oid[:10]}… qty={qty_int}")
            except Exception as e:
                self._log(f"ORPHAN SELL error: {str(e)[:200]}")
            return  # one side at a time

    async def _poll_orphan_order(self):
        oid = self.state.orphan_order_id
        if not oid:
            return
        now = time.time()
        # Reuse fill_poll_interval for cadence
        if now - (self.state.orphan_submit_ts or 0) < self.config.fill_poll_interval:
            return

        try:
            from bot.order_executor import get_order_status
            info = await get_order_status(oid, self.config) or {}
        except Exception as e:
            self._log(f"ORPHAN poll error: {str(e)[:120]}")
            # Let timeout logic below handle it
            info = {}

        filled = bool(info.get("filled"))
        size_matched = float(info.get("size_matched") or 0)
        st = (info.get("order_status") or "").upper()
        elapsed = now - (self.state.orphan_submit_ts or now)

        if filled or size_matched >= max(1, self.state.orphan_qty) - 0.5:
            self._log(
                f"ORPHAN SELL filled: {size_matched:.2f}/{self.state.orphan_qty} "
                f"({self.state.orphan_side} @ ${self.state.orphan_price:.3f})"
            )
            self._clear_orphan()
            return

        if st in ("CANCELED", "CANCELLED", "EXPIRED", "REJECTED"):
            self._log(f"ORPHAN SELL {st.lower()} by exchange (matched={size_matched:.2f}) — re-check next cycle")
            self._clear_orphan()
            return

        # Timeout (2× fill_timeout) → cancel and re-probe next cycle at fresh mid
        if elapsed > max(30.0, 2 * (self.config.fill_timeout or 20)):
            try:
                from bot.order_executor import cancel_order
                await cancel_order(oid, self.config)
            except Exception as e:
                self._log(f"ORPHAN cancel error: {str(e)[:120]}")
            self._log(f"ORPHAN SELL timeout ({elapsed:.0f}s, matched={size_matched:.2f}) — cancelled, will re-probe")
            self._clear_orphan()

    def _clear_orphan(self):
        self.state.orphan_side = None
        self.state.orphan_token_id = None
        self.state.orphan_qty = 0
        self.state.orphan_price = None
        self.state.orphan_order_id = None
        self.state.orphan_submit_ts = 0.0
        # Re-check on-chain in ~30s (give exchange time to settle)
        self.state.orphan_last_check_ts = time.time()
        self.state.save()

    def _compute_qty(self, price: float, q_win: float) -> int:
        """Determine how many shares to buy for a new entry.

        Modes:
          * "fixed" — always `self.config.trade_size`
          * "kelly" — fractional Kelly on a hold-to-expiry binary bet:
                f* = (q - p) / (1 - p),    q = win-prob @ expiry, p = entry price
                stake = bank * kelly_fraction * f*
                shares = floor(stake / p)
              Negative edge → 0 (skip). Clamped to [kelly_min_shares, kelly_max_shares].
        """
        mode = (self.config.sizing_mode or "fixed").lower()

        if mode != "kelly":
            return max(0, int(self.config.trade_size))

        # Kelly
        if price <= 0 or price >= 1:
            return 0
        f = (q_win - price) / (1.0 - price)
        if f <= 0:
            return 0

        k = float(self.config.kelly_fraction or 0.5)
        k = max(0.0, min(1.0, k))
        bank = float(self.state.bank) if self.state.bank and self.state.bank > 0 else float(self.config.capital)
        stake = bank * k * f
        qty = int(stake // price)  # whole shares only

        lo = int(self.config.kelly_min_shares or 1)
        hi = int(self.config.kelly_max_shares or 1000)
        if qty < lo:
            # Below min — check if we can afford the min
            if bank >= lo * price:
                qty = lo
            else:
                return 0
        if qty > hi:
            qty = hi
        return qty

    async def run(self):
        self._running = True
        self.state.running = True
        self._log("Scalper started")

        while self._running:
            try:
                await self._tick()
            except Exception as e:
                logger.error(f"Scalper tick error: {e}")
                self.state.errors.append({"ts": time.time(), "msg": str(e)[:200]})
                if len(self.state.errors) > 20:
                    self.state.errors = self.state.errors[-20:]
            self.state.last_heartbeat = time.time()
            self.state.save()
            await asyncio.sleep(1)

    # ---------- Core calculations ----------
    def _calc_p_session(self, btc_price, btc_open, tau, sigma) -> Optional[float]:
        if not sigma or tau <= 0 or not btc_open:
            return None
        if btc_price == btc_open:
            return 0.5
        try:
            d2 = math.log(btc_price / btc_open) / (sigma * math.sqrt(tau))
            return norm_cdf(d2)
        except (ValueError, ZeroDivisionError):
            return None

    def _calc_p_short(self, sigma) -> float:
        """Short-term direction based on momentum."""
        if not sigma or sigma <= 0:
            return 0.5
        mom = self.ewma.momentum()
        if mom == 0:
            return 0.5
        try:
            d2 = mom / sigma
            return norm_cdf(d2)
        except (ValueError, ZeroDivisionError):
            return 0.5

    def _vol_regime(self, sigma_ann: float) -> str:
        if sigma_ann is None:
            return "NO_DATA"
        if sigma_ann > self.config.max_sigma_ann:
            return "EXTREME_VOL"
        if sigma_ann < self.config.min_sigma_ann:
            return "DEAD_MARKET"
        return "OK"

    # ---------- Commands from UI ----------
    async def _process_commands(self):
        if not os.path.exists(CMD_FILE):
            return
        try:
            with open(CMD_FILE) as f:
                cmd = json.load(f)
            os.remove(CMD_FILE)
        except Exception:
            try: os.remove(CMD_FILE)
            except Exception: pass
            return

        name = cmd.get("cmd")
        if name == "cancel_pending":
            if self.state.pending_order_id:
                await self._cancel_pending("manual cancel from UI")
            else:
                self._log("manual cancel: no pending order")
        elif name == "force_close":
            if self.state.position_side:
                # Aggressive close: drop below best bid to get a fast maker-or-taker fill
                saved_ask = self.config.ask_offset
                try:
                    self.config.ask_offset = -0.02  # sell below mid — likely instant maker fill
                    await self._close_position("manual force_close from UI", force=True)
                finally:
                    self.config.ask_offset = saved_ask
            else:
                self._log("manual force_close: no open position")
        elif name == "reset_session":
            self.state.trades_in_session = 0
            self.state.last_trade_tick = -999
            self._log("session counters reset from UI")

    # ---------- Main tick ----------
    async def _tick(self):
        self.reload_config()
        await self._process_commands()

        if self.config.market_type == "15m":
            market = self.finder.current_15m
            poller = self.poller_15m
        else:
            market = self.finder.current_5m
            poller = self.poller_5m

        if not market:
            self.state.current_slug = None
            return

        slug = market["slug"]
        now = int(time.time())

        # Session transition
        if slug != self._tracked_slug:
            # Close any open paper position from previous session (should be rare)
            if self.state.position_side and self._tracked_slug:
                await self._close_position("new session started", force=True)
            # Count skipped session
            if (
                self._tracked_slug
                and self.config.enabled
                and self.state.trades_in_session == 0
            ):
                self.state.skipped += 1

            self._tracked_slug = slug
            self._session_start_ts = market["ts_start"]
            self.state.current_slug = slug
            self.state.current_btc_open = self.chainlink.price
            self.state.trades_in_session = 0
            self.state.last_trade_tick = -999
            self.state.taker_trades_session = 0
            self.state.maker_trades_session = 0
            self.state.taker_last_skip_reason = None
            self.ewma = EWMAWithMomentum(lambda_=self.config.ewma_lambda)
            self._log(f"New {self.config.market_type} window: {slug}")

        # Backfill btc_open from session file
        if self.state.current_btc_open is None:
            try:
                session_file = os.path.join(BASE_DIR, "data", "sessions", f"{slug}.json")
                if os.path.exists(session_file):
                    with open(session_file) as f:
                        sess = json.load(f)
                    bo = sess.get("btc_open")
                    if bo:
                        self.state.current_btc_open = bo
            except Exception:
                pass
            if self.state.current_btc_open is None and self.chainlink.price:
                self.state.current_btc_open = self.chainlink.price

        # Feed EWMA
        if self.chainlink.price:
            self.ewma.update(self.chainlink.price)

        # Update state
        self.state.current_btc = self.chainlink.price
        snap = poller.snapshot() if poller else {}
        self.state.current_up_mid = snap.get("up_mid")
        self.state.current_down_mid = snap.get("down_mid")
        self.state.current_up_bid = snap.get("up_bid")
        self.state.current_up_ask = snap.get("up_ask")
        self.state.current_down_bid = snap.get("down_bid")
        self.state.current_down_ask = snap.get("down_ask")
        self.state.current_spread_up = snap.get("spread_up")
        self.state.current_spread_down = snap.get("spread_down")

        ts_start = market["ts_start"]
        ts_end = market["ts_end"]
        duration = ts_end - ts_start
        self.state.session_elapsed = max(0, now - ts_start)
        self.state.time_left = max(0, ts_end - now)

        sigma = self.ewma.get_sigma()
        sigma_ann = self.ewma.get_sigma_annualized()
        self.state.sigma = sigma
        self.state.sigma_annualized = sigma_ann
        self.state.dt = adaptive_horizon(sigma) if sigma else 8
        self.state.momentum = self.ewma.momentum()
        self.state.vol_regime = self._vol_regime(sigma_ann)

        # Compute probabilities
        if (
            self.state.current_btc
            and self.state.current_btc_open
            and self.state.time_left > 0
            and sigma
        ):
            self.state.p_session = self._calc_p_session(
                self.state.current_btc, self.state.current_btc_open, self.state.time_left, sigma
            )
            self.state.p_short = self._calc_p_short(sigma)
        else:
            self.state.p_session = None
            self.state.p_short = None

        # Update position unrealized
        self._update_position_mark()

        if not self.config.enabled:
            return

        # Safety
        if self.state.pnl_today <= -self.config.max_loss_per_day:
            return
        if self.state.trades_today >= self.config.max_trades_per_day:
            return

        # Vol regime gate
        if self.state.vol_regime != "OK":
            return

        # Poll any pending maker order first
        if self.state.pending_order_id:
            await self._check_pending_order()

        # End-of-session: cancel pending, close any open position
        if self.state.time_left <= self.config.stop_before:
            if self.state.pending_order_id:
                await self._cancel_pending("session ending")
            if self.state.position_side:
                await self._close_position("session ending", force=True)
            return

        # If we have a pending order, don't take new actions
        if self.state.pending_order_id:
            return

        # Warm-up
        if self.state.session_elapsed < self.config.start_after:
            return

        if sigma is None or self.state.p_session is None or self.state.p_short is None:
            return

        # Main decision
        if self.state.position_side is None:
            # Reconcile orphan on-chain shares (left over from failed SELLs)
            # before looking for new entries. Maker-only.
            await self._reconcile_orphans(market)
            # If an orphan SELL is in-flight, don't open a new position.
            if self.state.orphan_order_id:
                return
            await self._maybe_enter(market)
        else:
            # Looking to exit
            await self._maybe_exit()

    def _update_position_mark(self):
        if not self.state.position_side:
            self.state.position_current_mid = None
            self.state.position_unrealized_pct = None
            return
        mid = self.state.current_up_mid if self.state.position_side == "Up" else self.state.current_down_mid
        if mid and self.state.position_entry_price:
            self.state.position_current_mid = mid
            self.state.position_unrealized_pct = (mid - self.state.position_entry_price) / self.state.position_entry_price

    # ---------- Taker eligibility ----------
    def _get_side_book(self, side: str):
        """Return (bid, ask, mid) for the requested side; any may be None."""
        if side == "Up":
            return self.state.current_up_bid, self.state.current_up_ask, self.state.current_up_mid
        return self.state.current_down_bid, self.state.current_down_ask, self.state.current_down_mid

    def _pick_entry_order(self, side: str, edge: float):
        """Decide order_type + limit_price for a new entry.

        Taker (FOK at best ask) is used only when every guard passes — tight
        spread, price in the liquid [0.30, 0.70] zone, post-cost edge still
        positive, and we're not in the first / last minutes of the session.
        Otherwise fall back to resting maker bid at mid − bid_offset.

        Returns (order_type, limit_price, skip_reason or None).
        """
        bid, ask, mid = self._get_side_book(side)
        cfg = self.config
        maker_price = round(max(0.01, (mid or 0.0) - cfg.bid_offset), 3)

        if not cfg.taker_enabled:
            return ("maker", maker_price, "taker_disabled")
        if mid is None or ask is None or bid is None:
            return ("maker", maker_price, "no_book")
        if ask <= 0 or ask >= 1 or bid <= 0 or bid >= 1:
            return ("maker", maker_price, "bad_book")
        if not (cfg.taker_price_min <= mid <= cfg.taker_price_max):
            return ("maker", maker_price, f"price_oob mid={mid:.3f}")
        spread = ask - bid
        half_spread = max(0.0, ask - mid)
        if spread > cfg.taker_max_spread:
            return ("maker", maker_price, f"spread={spread:.3f}>max={cfg.taker_max_spread}")
        if half_spread > cfg.taker_max_half_spread:
            return ("maker", maker_price, f"half_spread={half_spread:.3f}>max={cfg.taker_max_half_spread}")
        edge_after = edge - half_spread
        if edge_after < cfg.taker_min_edge_after_cost:
            return ("maker", maker_price, f"edge_after={edge_after:.3f}<min={cfg.taker_min_edge_after_cost}")
        tl = self.state.time_left or 0
        if tl < cfg.taker_time_left_min_sec:
            return ("maker", maker_price, f"time_left={tl}s<min={cfg.taker_time_left_min_sec}")
        if tl > cfg.taker_time_left_max_sec:
            return ("maker", maker_price, f"time_left={tl}s>max={cfg.taker_time_left_max_sec}")
        # All guards pass → FOK at best ask
        taker_price = round(min(0.99, ask), 3)
        return ("taker", taker_price, None)

    def _taker_exit_price(self, side: str):
        """For stop-loss / hard-reversal exits: try FOK at best bid of our side.
        Returns (limit_price, reason_if_skip)."""
        bid, ask, mid = self._get_side_book(side)
        cfg = self.config
        if mid is None or bid is None or ask is None:
            return (None, "no_book")
        if bid <= 0 or bid >= 1:
            return (None, "bad_bid")
        # Use the same spread caps to avoid dumping into a thin book.
        spread = ask - bid
        half_spread = max(0.0, mid - bid)
        if spread > cfg.taker_max_spread:
            return (None, f"spread={spread:.3f}>max={cfg.taker_max_spread}")
        if half_spread > cfg.taker_max_half_spread:
            return (None, f"half_spread_bid={half_spread:.3f}>max={cfg.taker_max_half_spread}")
        return (round(max(0.01, bid), 3), None)

    async def _maybe_enter(self, market):
        if self.state.trades_in_session >= self.config.max_trades_per_session:
            return
        # Cooldown
        if self.state.session_elapsed - self.state.last_trade_tick < self.config.cooldown:
            return

        P_s = self.state.p_session
        P_sh = self.state.p_short
        if P_s is None or P_sh is None:
            return

        # Side by P_session
        if P_s > 0.55:
            side = "Up"
            token_mid = self.state.current_up_mid
            p_conf = P_sh  # P_short confirms Up direction
        elif P_s < 0.45:
            side = "Down"
            token_mid = self.state.current_down_mid
            p_conf = 1 - P_sh
        else:
            return  # session outcome unclear

        if not token_mid or token_mid <= 0 or token_mid >= 1:
            return

        # Short-term must confirm
        if p_conf < self.config.p_entry:
            return

        # Edge
        edge = P_s - token_mid if side == "Up" else (1 - P_s) - token_mid
        if edge < self.config.entry_edge:
            return

        # Choose maker vs taker for this entry.
        order_type, limit_price, taker_skip = self._pick_entry_order(side, edge)
        self.state.taker_last_skip_reason = taker_skip
        if limit_price is None or limit_price <= 0 or limit_price >= 1:
            return

        # === SIZING (fixed shares OR fractional Kelly) ===
        # Win-prob @ expiry for chosen side: q = P_s (Up) or 1-P_s (Down)
        q_side = P_s if side == "Up" else (1.0 - P_s)
        qty = self._compute_qty(limit_price, q_side)
        if qty <= 0:
            self._log(
                f"Skip entry: qty=0 (mode={self.config.sizing_mode} "
                f"q={q_side:.3f} price={limit_price:.3f})"
            )
            return

        # === EXECUTE ===
        trade = {
            "slug": market["slug"],
            "side": side,
            "entry_price": limit_price,
            "entry_mid": round(token_mid, 4),
            "shares": qty,
            "sizing_mode": self.config.sizing_mode,
            "kelly_fraction": self.config.kelly_fraction if self.config.sizing_mode == "kelly" else None,
            "p_session_entry": round(P_s, 4),
            "p_short_entry": round(P_sh, 4),
            "edge": round(edge, 4),
            "sigma": round(self.state.sigma or 0, 8),
            "dt": self.state.dt,
            "entered_at": time.time(),
            "entered_tick": self.state.session_elapsed,
            "order_type": order_type,
            "paper": self.config.paper_mode,
            "status": "open",
        }

        # Remember token_id for SELL later
        trade["token_id"] = market["up_token_id"] if side == "Up" else market["down_token_id"]

        if self.config.paper_mode:
            # --- Honest paper: model real fill dynamics ---
            fill_price = limit_price
            aborted_reason = None
            if self.config.honest_paper:
                import random
                _, ask_px, _ = self._get_side_book(side)
                if order_type == "maker":
                    # Simulate: maker BUY only partially reliable; when it fills
                    # it tends to fill at the worst price inside the quote (ask)
                    # because by the time anyone hits our bid, the market moved.
                    if random.random() > self.config.paper_maker_fill_prob:
                        aborted_reason = (
                            f"maker-not-filled (prob={self.config.paper_maker_fill_prob:.0%})"
                        )
                    else:
                        fill_price = ask_px if ask_px else limit_price
                else:  # taker
                    fill_price = ask_px if ask_px else limit_price

            if aborted_reason:
                # Don't open position, but count as attempt (same as live cancel)
                self._log(
                    f"PAPER skip entry {side} [{order_type}] — {aborted_reason}"
                )
                self.state.last_trade_tick = self.state.session_elapsed
                return

            self._log(
                f"BUY {side} @ ${fill_price:.3f} x{qty} "
                f"[{order_type}/{self.config.sizing_mode}] "
                f"(P_sess={P_s:.3f}, P_short={P_sh:.3f}, edge={edge:.3f}"
                f"{' honest' if self.config.honest_paper else ''})"
            )
            trade["fill_price"] = fill_price
            trade["limit_price"] = limit_price
            # Paper: immediate fill at fill_price (ask for honest, limit for legacy)
            self.state.position_side = side
            self.state.position_qty = qty
            self.state.position_entry_price = fill_price
            self.state.position_entry_tick = self.state.session_elapsed
            self.state.trades_in_session += 1
            self.state.last_trade_tick = self.state.session_elapsed
            self.state.last_entry_type = order_type
            if order_type == "taker":
                self.state.taker_trades_session += 1
            else:
                self.state.maker_trades_session += 1
            self._current_open_trade = trade
            self._save_trade(trade)
        else:
            try:
                from bot.order_executor import submit_order
                clob_trade = {
                    "side": "BUY",
                    "price": limit_price,
                    "shares": qty,
                    "order_type": order_type,
                    "token_id": trade["token_id"],
                }
                result = await submit_order(clob_trade, self.config)
                order_id = result.get("order_id")
                trade["submit_result"] = str(result)[:300]
                trade["order_id"] = order_id
                trade["status"] = "pending_fill"

                if not order_id:
                    trade["status"] = "error"
                    trade["error"] = f"no order_id in response: {str(result)[:200]}"
                    self._save_trade(trade)
                    self.state.trades_in_session += 1
                    self.state.last_trade_tick = self.state.session_elapsed
                    self._log(f"BUY missing order_id")
                    return

                # Record pending — DO NOT open position yet; wait for fill confirmation
                self.state.pending_order_id = order_id
                self.state.pending_intent = "OPEN"
                self.state.pending_token_side = side
                self.state.pending_token_id = trade["token_id"]
                self.state.pending_price = limit_price
                self.state.pending_qty = qty
                self.state.pending_submit_ts = time.time()
                self.state.pending_last_poll_ts = 0.0
                self.state.pending_size_matched = 0.0

                self.state.trades_in_session += 1
                self.state.last_trade_tick = self.state.session_elapsed
                self.state.last_entry_type = order_type
                if order_type == "taker":
                    self.state.taker_trades_session += 1
                else:
                    self.state.maker_trades_session += 1
                self._current_open_trade = trade
                self._save_trade(trade)
                self._log(f"LIVE BUY ({order_type}) {side} @ ${limit_price:.3f} id={order_id[:10]}... awaiting fill")
            except Exception as e:
                trade["status"] = "error"
                trade["error"] = str(e)
                self._save_trade(trade)
                self.state.trades_in_session += 1
                self.state.last_trade_tick = self.state.session_elapsed
                self._log(f"BUY failed: {str(e)[:80]}")
                return

    async def _maybe_exit(self):
        pos_side = self.state.position_side
        entry = self.state.position_entry_price
        if not pos_side or not entry:
            return
        unrealized = self.state.position_unrealized_pct
        if unrealized is None:
            return

        P_s = self.state.p_session or 0.5
        P_sh = self.state.p_short or 0.5

        reason = None

        # 1. Take profit
        if unrealized >= self.config.exit_profit:
            # Check if momentum weakening
            if pos_side == "Up" and P_sh < 0.55:
                reason = f"take profit +{unrealized*100:.1f}% (momentum wanes)"
            elif pos_side == "Down" and P_sh > 0.45:
                reason = f"take profit +{unrealized*100:.1f}% (momentum wanes)"

        # 2. Stop loss
        if reason is None and unrealized <= self.config.stop_loss:
            reason = f"stop loss {unrealized*100:.1f}%"

        # 3. Signal reversal
        if reason is None:
            if pos_side == "Up" and P_s < 0.45:
                reason = f"session reversal P_s={P_s:.2f}"
            elif pos_side == "Down" and P_s > 0.55:
                reason = f"session reversal P_s={P_s:.2f}"

        # 4. Short-term reversal (only exit if in profit)
        if reason is None and unrealized > 0:
            if pos_side == "Up" and P_sh < self.config.p_exit:
                reason = f"short reversal P_sh={P_sh:.2f}"
            elif pos_side == "Down" and (1 - P_sh) < self.config.p_exit:
                reason = f"short reversal P_sh={P_sh:.2f}"

        if reason:
            await self._close_position(reason)

    async def _close_position(self, reason: str, force: bool = False):
        pos_side = self.state.position_side
        entry = self.state.position_entry_price
        qty = self.state.position_qty
        if not pos_side or not entry or not qty:
            return

        # Back-off after repeated SELL failures (typical cause:
        # "not enough balance" from CLOB when the on-chain size is slightly
        # below what we remember). Without back-off we would hammer the API
        # every ~2 s until it rate-limits us.
        now = time.time()
        if not force and self.state.sell_next_retry_ts and now < self.state.sell_next_retry_ts:
            return

        # Current mid
        mid = self.state.current_up_mid if pos_side == "Up" else self.state.current_down_mid
        if not mid or mid <= 0 or mid >= 1:
            if not force:
                return
            mid = entry  # fallback: zero PnL

        # Default exit: maker ask at mid + offset.
        exit_price = round(min(0.99, mid + self.config.ask_offset), 3)
        exit_order_type = "maker"

        # Upgrade to taker (FOK at best bid) on hard exits — stop-loss or
        # signal reversal — where speed matters more than cost. Gated by
        # the same spread checks as entries so we don't dump into a thin
        # book. Take-profit and soft short-reversal stay maker (we can
        # afford to wait for a fill at mid + offset).
        r_l = (reason or "").lower()
        is_stop = "stop loss" in r_l
        is_rev  = "session reversal" in r_l
        if self.config.taker_enabled and (
            (is_stop and self.config.taker_on_stop_loss) or
            (is_rev  and self.config.taker_on_reversal) or
            force
        ):
            t_price, t_skip = self._taker_exit_price(pos_side)
            if t_price is not None:
                exit_price = t_price
                exit_order_type = "taker"
            elif t_skip:
                self._log(f"taker exit skipped ({t_skip}) — falling back to maker")

        trade = getattr(self, "_current_open_trade", None)
        if trade is None:
            trade = {
                "slug": self.state.current_slug,
                "side": pos_side,
                "entry_price": entry,
                "shares": qty,
                "entered_at": time.time() - self.state.session_elapsed,
                "order_type": "maker",
                "paper": self.config.paper_mode,
            }

        if self.config.paper_mode:
            self._log(f"PAPER SELL {pos_side} @ ${exit_price:.3f} ({reason})")
            self._settle_trade(trade, pos_side, entry, qty, exit_price, mid, reason)
            return

        # === LIVE MAKER SELL: submit + track fill ===
        token_id = trade.get("token_id")
        if not token_id:
            # Nothing to sell — mark settled with zero PnL and clear
            self._log(f"SELL skipped: no token_id for {pos_side}")
            trade["sell_error"] = "no token_id"
            self._settle_trade(trade, pos_side, entry, qty, entry, mid, f"{reason} (no token_id)")
            return

        try:
            from bot.order_executor import submit_order
            clob_trade = {
                "side": "SELL",
                "price": exit_price,
                "shares": qty,
                "order_type": exit_order_type,  # maker=GTC, taker=FOK (both fee=0)
                "token_id": token_id,
            }
            result = await submit_order(clob_trade, self.config)
            order_id = result.get("order_id")
            trade["sell_submit_result"] = str(result)[:300]
            trade["sell_order_id"] = order_id
            trade["pending_exit_price"] = exit_price
            trade["pending_exit_reason"] = reason
            trade["pending_exit_mid"] = round(mid, 4)

            if not order_id:
                trade["sell_error"] = f"no order_id: {str(result)[:200]}"
                self._log(f"SELL submit: no order_id — keeping position")
                self._save_trade(trade)
                return

            self.state.pending_order_id = order_id
            self.state.pending_intent = "CLOSE"
            self.state.pending_token_side = pos_side
            self.state.pending_token_id = token_id
            self.state.pending_price = exit_price
            self.state.pending_qty = qty
            self.state.pending_submit_ts = time.time()
            self.state.pending_last_poll_ts = 0.0
            self.state.pending_size_matched = 0.0

            self._save_trade(trade)
            self._log(f"LIVE SELL ({exit_order_type}) {pos_side} @ ${exit_price:.3f} id={order_id[:10]}... awaiting fill ({reason})")
        except Exception as e:
            err = str(e)
            err_l = err.lower()
            trade["sell_error"] = err[:200]
            self._save_trade(trade)
            self._log(f"SELL submit failed: {err[:80]} — position retained")
            self.state.sell_fail_count += 1
            self.state.sell_last_fail_ts = time.time()

            # Terminal errors — the market is gone or the token no longer
            # has an orderbook (typical when a 15-min binary option has
            # resolved). No amount of retry will ever succeed. Force-settle
            # the trade at 0 and clear the phantom position so the bot can
            # start the next session clean.
            terminal = (
                "orderbook" in err_l
                or "market resolved" in err_l
                or "resolved" in err_l
                or "not found" in err_l
                or "expired" in err_l
            )
            if terminal:
                self._log(f"SELL impossible (market gone) — settling position at $0")
                pos_side2 = self.state.position_side or pos_side
                entry2 = self.state.position_entry_price or entry
                qty2 = self.state.position_qty or qty
                self._settle_trade(
                    trade, pos_side2, entry2, qty2,
                    0.0, 0.0, f"{reason} (market resolved / orderbook gone)",
                )
                self.state.sell_fail_count = 0
                self.state.sell_next_retry_ts = 0.0
                return

            # "not enough balance" / "insufficient" → on-chain size <
            # position_qty (typical after a maker partial fill that
            # returned e.g. 14.9977 shares for a 15-share order, OR a
            # previous SELL partially matched before being cancelled).
            # Query actual on-chain size from Polymarket data-api and
            # sync position_qty to reality in ONE step (no 15→14→13 loop).
            low_balance = ("not enough balance" in err_l) or ("insufficient" in err_l)
            if low_balance:
                real_qty = await self._query_onchain_position(token_id)
                if real_qty is not None:
                    real_qty_int = int(math.floor(real_qty))
                    if real_qty_int <= 0:
                        self._log(f"SELL impossible — on-chain balance is 0 ({real_qty:.4f}), settling trade")
                        pos_side2 = self.state.position_side or pos_side
                        entry2 = self.state.position_entry_price or entry
                        qty2 = self.state.position_qty or qty
                        # Nothing left to sell — realized pnl is the BUY cost already paid;
                        # settle at entry (zero unrealized) so the trade exits the open state.
                        self._settle_trade(
                            trade, pos_side2, entry2, qty2,
                            entry2, mid, f"{reason} (on-chain balance depleted)",
                        )
                        self.state.sell_fail_count = 0
                        self.state.sell_next_retry_ts = 0.0
                        return
                    if real_qty_int < self.state.position_qty:
                        self._log(f"SELL qty synced to on-chain: {self.state.position_qty} → {real_qty_int}")
                        self.state.position_qty = real_qty_int
                        self.state.sell_next_retry_ts = self.state.sell_last_fail_ts + 2.0
                        return
                # Fallback (API failed): decrement by 1, as before
                if self.state.position_qty > 1:
                    self.state.position_qty -= 1
                    self._log(f"SELL qty reduced to {self.state.position_qty} (balance mismatch, API fallback)")
                    self.state.sell_next_retry_ts = self.state.sell_last_fail_ts + 2.0
                    return

            # Generic transient error — exponential back-off: 5s,10s,20s,30s
            delay = min(30.0, 5.0 * (2 ** min(self.state.sell_fail_count - 1, 3)))
            self.state.sell_next_retry_ts = self.state.sell_last_fail_ts + delay
            # Do NOT clear position — try again after back-off

    # ---------- Pending maker order tracking ----------
    async def _check_pending_order(self):
        """Poll CLOB for pending maker order; handle fill / timeout / cancel."""
        order_id = self.state.pending_order_id
        if not order_id:
            return

        now = time.time()
        # Throttle polls
        if now - self.state.pending_last_poll_ts < self.config.fill_poll_interval:
            # Check timeout anyway
            if now - self.state.pending_submit_ts > self.config.fill_timeout:
                await self._cancel_pending("fill timeout")
            return

        self.state.pending_last_poll_ts = now

        try:
            from bot.order_executor import get_order_status
            info = await get_order_status(order_id, self.config)
        except Exception as e:
            self._log(f"Pending status poll failed: {str(e)[:80]}")
            # Keep trying; will timeout eventually
            if now - self.state.pending_submit_ts > self.config.fill_timeout:
                await self._cancel_pending("fill timeout (polling errors)")
            return

        filled = info.get("filled", False)
        partial = info.get("partially_filled", False)
        size_matched = float(info.get("size_matched") or 0)
        st = info.get("order_status", "")
        self.state.pending_size_matched = size_matched

        if filled:
            await self._on_pending_filled(fill_size=size_matched or self.state.pending_qty)
            return

        # Cancelled / failed externally
        if st in ("CANCELED", "CANCELLED", "EXPIRED", "REJECTED"):
            if partial or size_matched > 0:
                await self._on_pending_filled(fill_size=size_matched, partial=True, note=st)
            else:
                self._log(f"Pending order {st.lower()} before fill; clearing")
                self._clear_pending()
            return

        # Timeout → cancel (and treat any partial as a fill)
        if now - self.state.pending_submit_ts > self.config.fill_timeout:
            await self._cancel_pending("fill timeout", size_matched=size_matched)

    async def _on_pending_filled(self, fill_size: float, partial: bool = False, note: str = ""):
        """Promote pending order into actual position (OPEN) or settle (CLOSE)."""
        intent = self.state.pending_intent
        side = self.state.pending_token_side
        price = self.state.pending_price
        token_id = self.state.pending_token_id
        # Use floor() — never overstate the on-chain holding. Maker fills can
        # return fractional sizes (e.g. 14.9977 for a 15-share order). If we
        # store 15 as position_qty, the subsequent SELL of 15 gets rejected
        # with "not enough balance" because the wallet actually holds 14.9977.
        # floor(14.9977) = 14 → SELL 14 succeeds, tiny dust left over.
        if fill_size:
            qty = int(math.floor(fill_size))
            if qty <= 0 and fill_size > 0:
                qty = 1  # sub-share fill: keep one so we remember to SELL
        else:
            qty = self.state.pending_qty

        trade = getattr(self, "_current_open_trade", None)

        if intent == "OPEN":
            # Position is now real
            self.state.position_side = side
            self.state.position_qty = qty
            self.state.position_entry_price = price
            self.state.position_entry_tick = self.state.session_elapsed
            if trade is not None:
                trade["fill_price"] = price
                trade["filled_qty"] = qty
                trade["status"] = "open"
                if partial:
                    trade["partial_fill"] = True
                self._save_trade(trade)
            tag = " (partial)" if partial else ""
            self._log(f"BUY FILLED {side} @ ${price:.3f} x{qty}{tag} — position open")
        elif intent == "CLOSE":
            # Settle the round-trip
            pos_side = self.state.position_side or side
            entry = self.state.position_entry_price or price
            exit_price = price
            exit_mid = (trade or {}).get("pending_exit_mid", exit_price)
            reason = (trade or {}).get("pending_exit_reason", "exit filled")
            if partial:
                reason = f"{reason} (partial {qty}/{self.state.pending_qty})"
            if trade is not None:
                trade["sell_filled"] = True
                trade["sell_filled_qty"] = qty
            self._settle_trade(trade or {
                "slug": self.state.current_slug, "side": pos_side,
                "entry_price": entry, "shares": qty,
                "order_type": "maker", "paper": False,
            }, pos_side, entry, qty, exit_price, exit_mid, reason)

        self._clear_pending()

    async def _cancel_pending(self, reason: str, size_matched: float = 0.0):
        order_id = self.state.pending_order_id
        if not order_id:
            return
        try:
            from bot.order_executor import cancel_order
            await cancel_order(order_id, self.config)
            self._log(f"Cancelled pending order ({reason})")
        except Exception as e:
            self._log(f"Cancel failed ({reason}): {str(e)[:80]}")

        intent = self.state.pending_intent

        # If something matched before cancel, treat it as (partial) fill
        if size_matched and size_matched > 0:
            await self._on_pending_filled(fill_size=size_matched, partial=True, note="cancelled")
            return

        if intent == "OPEN":
            # Cancelled before fill — no position, no stats change
            trade = getattr(self, "_current_open_trade", None)
            if trade is not None:
                trade["status"] = "cancelled"
                trade["cancel_reason"] = reason
                self._save_trade(trade)
                self._current_open_trade = None
            self._clear_pending()
        elif intent == "CLOSE":
            # SELL cancelled — position still open, just clear pending so we can retry
            trade = getattr(self, "_current_open_trade", None)
            if trade is not None:
                trade["sell_cancel_reason"] = reason
                self._save_trade(trade)
            self._clear_pending()
            self._log(f"SELL cancelled — position still open, will retry")

    def _clear_pending(self):
        self.state.pending_order_id = None
        self.state.pending_intent = None
        self.state.pending_token_side = None
        self.state.pending_token_id = None
        self.state.pending_price = None
        self.state.pending_qty = 0
        self.state.pending_submit_ts = 0.0
        self.state.pending_last_poll_ts = 0.0
        self.state.pending_size_matched = 0.0
        # Any SELL that got as far as submit -> pending means the CLOB
        # accepted it, so clear the back-off counters.
        self.state.sell_fail_count = 0
        self.state.sell_last_fail_ts = 0.0
        self.state.sell_next_retry_ts = 0.0

    def _settle_trade(self, trade: dict, pos_side: str, entry: float, qty: int,
                      exit_price: float, exit_mid: float, reason: str):
        pnl = qty * (exit_price - entry)
        # Honest paper: deduct Polymarket-like fee on both legs (paper trades only)
        fee = 0.0
        if self.config.paper_mode and self.config.honest_paper and self.config.paper_fee_pct > 0:
            fee = (qty * entry + qty * exit_price) * self.config.paper_fee_pct
            pnl -= fee
            trade["fee"] = round(fee, 4)
        trade["exit_price"] = exit_price
        trade["exit_mid"] = round(exit_mid, 4) if exit_mid else exit_price
        trade["exit_reason"] = reason
        trade["exited_at"] = time.time()
        trade["pnl"] = round(pnl, 4)
        trade["pnl_pct"] = round((exit_price - entry) / entry, 4) if entry > 0 else 0
        trade["won"] = pnl > 0
        trade["status"] = "settled"

        self.state.bank += pnl
        self.state.total_pnl += pnl
        self.state.pnl_today += pnl
        self.state.total_trades += 1
        self.state.trades_today += 1
        if pnl > 0:
            self.state.wins += 1
        else:
            self.state.losses += 1

        self.state.position_side = None
        self.state.position_qty = 0
        self.state.position_entry_price = None
        self.state.position_current_mid = None
        self.state.position_unrealized_pct = None

        self._save_trade(trade)
        self.state.save()
        self._current_open_trade = None

    def _save_trade(self, trade: dict):
        trades = []
        if os.path.exists(TRADES_FILE):
            try:
                with open(TRADES_FILE) as f:
                    trades = json.load(f)
            except Exception:
                pass
        found = False
        for i, t in enumerate(trades):
            if (
                t.get("slug") == trade.get("slug")
                and t.get("entered_at") == trade.get("entered_at")
                and t.get("side") == trade.get("side")
            ):
                trades[i] = trade
                found = True
                break
        if not found:
            trades.append(trade)
        trades = trades[-1000:]
        with open(TRADES_FILE, "w") as f:
            json.dump(trades, f, indent=2)

    def stop(self):
        self._running = False
        self.state.running = False
