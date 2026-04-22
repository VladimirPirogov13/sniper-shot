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

logger = logging.getLogger("scalper_live_eth")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_FILE = os.path.join(BASE_DIR, "data", "scalper_live_eth_state.json")
CONFIG_FILE = os.path.join(BASE_DIR, "data", "scalper_live_eth_config.json")
TRADES_FILE = os.path.join(BASE_DIR, "data", "scalper_live_eth_trades.json")


# ============================================================
# EWMA with momentum (tracks recent returns)
# ============================================================
class EWMAWithMomentum:
    def __init__(self, lambda_: float = 0.94, min_samples: int = 25, mom_window: int = 5):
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
class ScalperLiveEthConfig:
    enabled: bool = False
    paper_mode: bool = True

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

    # Timing
    start_after: int = 30          # seconds from session start
    stop_before: int = 5           # seconds to end — close everything
    cooldown: int = 10             # min seconds between trades
    max_trades_per_session: int = 6

    # Model
    ewma_lambda: float = 0.94
    obi_weight: float = 0.20
    min_sigma_ann: float = 0.05    # skip if <5% annualized (dead market)
    max_sigma_ann: float = 2.00    # skip if >200% (flash crash)

    # Position
    trade_size: int = 5
    capital: float = 100.0

    # Market
    market_type: str = "5m"

    # Safety
    max_loss_per_day: float = 20.0
    max_trades_per_day: int = 200

    # VPN
    use_vpn_for_orders: bool = True
    vpn_proxy: str = "socks5h://127.0.0.1:1080"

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
class ScalperLiveEthState:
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
    session_elapsed: int = 0
    time_left: int = 0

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
class ScalperLiveEthBot:
    def __init__(self, chainlink, poller_5m, poller_15m, finder):
        self.chainlink = chainlink
        self.poller_5m = poller_5m
        self.poller_15m = poller_15m
        self.finder = finder

        self.config = ScalperLiveEthConfig.load()
        self.state = ScalperLiveEthState()
        self.state.bank = self.config.capital

        self.ewma = EWMAWithMomentum(lambda_=self.config.ewma_lambda)
        self._running = False
        self._tracked_slug: Optional[str] = None
        self._session_start_ts: Optional[int] = None

        self._reconcile_from_trades()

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
            f"[SCALPER_LIVE_ETH] Reconciled from {total_trades} round-trips: "
            f"bank=${bank:.2f} pnl=${total_pnl:+.2f} W/L={wins}/{losses}"
        )

    def reload_config(self):
        new_cfg = ScalperLiveEthConfig.load()
        if new_cfg.ewma_lambda != self.config.ewma_lambda:
            self.ewma = EWMAWithMomentum(lambda_=new_cfg.ewma_lambda)
        self.config = new_cfg
        self.state.enabled = new_cfg.enabled
        self.state.paper_mode = new_cfg.paper_mode

    def _log(self, msg: str):
        self.state.last_action = msg
        self.state.last_action_time = time.time()
        logger.info(f"[SCALPER_LIVE_ETH] {msg}")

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

    # ---------- Main tick ----------
    async def _tick(self):
        self.reload_config()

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

        # End-of-session: close everything
        if self.state.time_left <= self.config.stop_before:
            if self.state.position_side:
                await self._close_position("session ending", force=True)
            return

        # Warm-up
        if self.state.session_elapsed < self.config.start_after:
            return

        if sigma is None or self.state.p_session is None or self.state.p_short is None:
            return

        # Main decision
        if self.state.position_side is None:
            # Looking to enter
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

        # Maker bid at mid - offset
        limit_price = round(max(0.01, token_mid - self.config.bid_offset), 3)
        if limit_price <= 0 or limit_price >= 1:
            return

        # === EXECUTE ===
        trade = {
            "slug": market["slug"],
            "side": side,
            "entry_price": limit_price,
            "entry_mid": round(token_mid, 4),
            "shares": self.config.trade_size,
            "p_session_entry": round(P_s, 4),
            "p_short_entry": round(P_sh, 4),
            "edge": round(edge, 4),
            "sigma": round(self.state.sigma or 0, 8),
            "dt": self.state.dt,
            "entered_at": time.time(),
            "entered_tick": self.state.session_elapsed,
            "order_type": "maker",
            "paper": self.config.paper_mode,
            "status": "open",
        }

        if self.config.paper_mode:
            self._log(
                f"BUY {side} @ ${limit_price:.3f} x{self.config.trade_size} "
                f"(P_sess={P_s:.3f}, P_short={P_sh:.3f}, edge={edge:.3f})"
            )
            trade["fill_price"] = limit_price  # paper fills instantly at limit
        else:
            try:
                from bot.order_executor import submit_order
                clob_trade = {
                    "slug": market["slug"],
                    "side": side,
                    "price": limit_price,
                    "shares": self.config.trade_size,
                    "order_type": "maker",
                    "token_id": market["up_token_id"] if side == "Up" else market["down_token_id"],
                }
                result = await submit_order(clob_trade, self.config)
                trade.update({"submit_result": str(result)[:300], "fill_price": limit_price})
                self._log(f"LIVE BUY {side} @ ${limit_price:.3f}")
            except Exception as e:
                trade["status"] = "error"
                trade["error"] = str(e)
                self._save_trade(trade)
                # Count failed attempt to prevent spam retries
                self.state.trades_in_session += 1
                self.state.last_trade_tick = self.state.session_elapsed
                self._log(f"Order failed: {str(e)[:80]}")
                return

        # Update state
        self.state.position_side = side
        self.state.position_qty = self.config.trade_size
        self.state.position_entry_price = limit_price
        self.state.position_entry_tick = self.state.session_elapsed
        self.state.trades_in_session += 1
        self.state.last_trade_tick = self.state.session_elapsed
        self._current_open_trade = trade
        self._save_trade(trade)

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

        # Current mid
        mid = self.state.current_up_mid if pos_side == "Up" else self.state.current_down_mid
        if not mid or mid <= 0 or mid >= 1:
            if not force:
                return
            mid = entry  # fallback: zero PnL

        # Maker ask at mid + offset
        exit_price = round(min(0.99, mid + self.config.ask_offset), 3)
        pnl = qty * (exit_price - entry)

        # Fetch the open trade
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

        trade["exit_price"] = exit_price
        trade["exit_mid"] = round(mid, 4)
        trade["exit_reason"] = reason
        trade["exited_at"] = time.time()
        trade["pnl"] = round(pnl, 4)
        trade["pnl_pct"] = round((exit_price - entry) / entry, 4) if entry > 0 else 0
        trade["won"] = pnl > 0
        trade["status"] = "settled"

        # Update stats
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
        self._log(f"SELL {pos_side} @ ${exit_price:.3f} PnL ${pnl:+.3f} ({reason})")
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
