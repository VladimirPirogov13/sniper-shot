"""Scalper LIVE (M5) — микроструктурный taker-скальпер Polymarket BTC 5m.

Ключевые принципы (v2, rewrite-from-scratch):
- Только TAKER ордера (FOK) — и на вход, и на выход. Fee=0, но пересекаем spread.
  Если FOK не исполнился → позиции нет. Никаких фантомных статусов.
- Каждое изменение позиции = реальный order_id → polling get_order_status → state
  обновляется только когда биржа подтвердила filled.
- PnL считается от fact-fill цен (size_matched × price), не от limit.
- Периодический on-chain sync (data-api /positions + USDC) как источник истины
  для bank и open qty.
- Восстановление state.load() на рестарте + hydrate pending ордера.
- 5 фильтров на входе: spread, edge-after-taker, BTC-momentum, price window, timing.

State machine:
    idle → [entry decision] → submit FOK BUY → pending_entry → polled
        ├ filled  → position open → [exit triggers] → submit FOK SELL → pending_exit → polled
        │                                               ├ filled → settled → idle
        │                                               └ !filled → retry next tick
        └ !filled → idle (nothing happened, reality unchanged)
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

import aiohttp

from bot.joystick import norm_cdf

logger = logging.getLogger("scalper_live")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_FILE = os.path.join(BASE_DIR, "data", "scalper_live_state.json")
CONFIG_FILE = os.path.join(BASE_DIR, "data", "scalper_live_config.json")
TRADES_FILE = os.path.join(BASE_DIR, "data", "scalper_live_trades.json")

DATA_API = "https://data-api.polymarket.com"


# ============================================================
# EWMA with momentum
# ============================================================
class EWMAWithMomentum:
    def __init__(self, lambda_: float = 0.94, min_samples: int = 20, mom_window: int = 5):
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
        return s * math.sqrt(365.25 * 24 * 3600) if s else None

    def momentum(self) -> float:
        return sum(self.recent_returns) if self.recent_returns else 0.0


def u_pct(entry, exit_):
    try:
        if not entry or entry <= 0:
            return 0.0
        return (exit_ - entry) / entry
    except Exception:
        return 0.0


# ============================================================
# Config
# ============================================================
@dataclass
class ScalperLiveConfig:
    enabled: bool = False
    paper_mode: bool = True

    # --- Entry filters (all AND) ---
    entry_edge: float = 0.04         # P_session − ask  (edge AFTER taker cost)
    p_entry_min: float = 0.62        # min P_session for Up (or 1−P for Down)
    max_spread: float = 0.03         # skip if (ask − bid) above this
    max_half_spread: float = 0.015   # skip if (ask − mid) above this
    price_min: float = 0.25          # ask must be in [price_min, price_max]
    price_max: float = 0.75
    momentum_z_min: float = 0.40     # |momentum|/sigma must exceed this in right direction

    # --- Exit triggers ---
    exit_profit: float = 0.04        # TP: (bid − fill_price)/fill_price ≥ +4%
    stop_loss: float = -0.08         # SL: ≤ −8%
    reversal_p_flip: float = 0.45    # Up pos: exit if P_session drops below; Down: above (1−this)

    # --- Timing ---
    start_after: int = 20
    stop_before: int = 10
    cooldown: int = 6
    max_trades_per_session: int = 8
    pending_timeout: int = 12        # cancel + retry if order not terminal after N sec

    # --- Model ---
    ewma_lambda: float = 0.94
    ewma_min_samples: int = 20
    min_sigma_ann: float = 0.015
    max_sigma_ann: float = 2.00

    # --- Position sizing ---
    trade_size: int = 5
    capital: float = 100.0           # paper mode starting bank only

    # --- Market ---
    market_type: str = "5m"

    # --- Safety ---
    max_loss_per_day: float = 20.0
    max_trades_per_day: int = 200

    # --- On-chain sync ---
    chain_sync_interval: int = 60

    # --- VPN for orders ---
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


# ============================================================
# State
# ============================================================
@dataclass
class ScalperLiveState:
    running: bool = False
    enabled: bool = False
    paper_mode: bool = True
    last_heartbeat: float = 0.0

    # --- Session context ---
    current_slug: Optional[str] = None
    current_up_token: Optional[str] = None
    current_down_token: Optional[str] = None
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

    # --- Model outputs ---
    sigma: Optional[float] = None
    sigma_annualized: Optional[float] = None
    p_session: Optional[float] = None
    momentum: float = 0.0
    momentum_z: Optional[float] = None
    vol_regime: str = "OK"

    # --- Open position (real, derived from fills) ---
    position_side: Optional[str] = None
    position_qty: float = 0.0
    position_fill_price: Optional[float] = None
    position_entered_at: Optional[float] = None
    position_current_bid: Optional[float] = None
    position_unrealized_pct: Optional[float] = None

    # --- Pending order (single slot) ---
    pending_order_id: Optional[str] = None
    pending_intent: Optional[str] = None       # "ENTER_Up" | "ENTER_Down" | "EXIT"
    pending_side: Optional[str] = None         # "BUY" | "SELL"
    pending_price: Optional[float] = None
    pending_shares: Optional[float] = None
    pending_token: Optional[str] = None
    pending_submitted_ts: Optional[float] = None

    # --- Session stats ---
    trades_in_session: int = 0
    last_trade_ts: float = 0.0
    last_action: str = "idle"
    last_action_time: float = 0.0
    last_skip_reason: Optional[str] = None

    # --- Lifetime totals ---
    bank: float = 100.0
    onchain_usdc: Optional[float] = None
    onchain_positions: list = field(default_factory=list)
    last_chain_sync: float = 0.0

    trades_today: int = 0
    pnl_today: float = 0.0
    total_trades: int = 0
    total_pnl: float = 0.0
    wins: int = 0
    losses: int = 0
    skipped: int = 0
    errors: list = field(default_factory=list)

    @classmethod
    def load(cls):
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        if os.path.exists(STATE_FILE):
            try:
                with open(STATE_FILE) as f:
                    data = json.load(f)
                return cls(**{k: v for k, v in data.items() if k in cls.__dataclass_fields__})
            except Exception as e:
                logger.error(f"State load failed: {e}")
        return cls()

    def save(self):
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        with open(STATE_FILE, "w") as f:
            json.dump(asdict(self), f, indent=2, default=str)


# ============================================================
# Bot
# ============================================================
class ScalperLiveBot:
    def __init__(self, chainlink, poller_5m, poller_15m, finder):
        self.chainlink = chainlink
        self.poller_5m = poller_5m
        self.poller_15m = poller_15m
        self.finder = finder

        self.config = ScalperLiveConfig.load()
        self.state = ScalperLiveState.load()

        # Flags always follow config
        self.state.enabled = self.config.enabled
        self.state.paper_mode = self.config.paper_mode

        # Paper bank resets to capital only if unset
        if self.state.paper_mode and not self.state.bank:
            self.state.bank = self.config.capital

        self.ewma = EWMAWithMomentum(
            lambda_=self.config.ewma_lambda,
            min_samples=self.config.ewma_min_samples,
        )

        self._running = False
        self._tracked_slug: Optional[str] = None
        self._current_open_trade: Optional[dict] = None

        logger.info(
            f"[SCALPER_LIVE] init: enabled={self.config.enabled} paper={self.config.paper_mode} "
            f"bank=${self.state.bank:.2f} open_pos={self.state.position_side} "
            f"pending={self.state.pending_order_id}"
        )

    # ---------- Utilities ----------
    def reload_config(self):
        new = ScalperLiveConfig.load()
        if (new.ewma_lambda != self.config.ewma_lambda
                or new.ewma_min_samples != self.config.ewma_min_samples):
            self.ewma = EWMAWithMomentum(
                lambda_=new.ewma_lambda, min_samples=new.ewma_min_samples,
            )
        self.config = new
        self.state.enabled = new.enabled
        self.state.paper_mode = new.paper_mode

    def _log(self, msg: str):
        self.state.last_action = msg
        self.state.last_action_time = time.time()
        logger.info(f"[SCALPER_LIVE] {msg}")

    def _err(self, e):
        self.state.errors.append({"ts": time.time(), "msg": str(e)[:200]})
        if len(self.state.errors) > 20:
            self.state.errors = self.state.errors[-20:]

    # ---------- Run loop ----------
    async def run(self):
        self._running = True
        self.state.running = True
        self._log("Scalper LIVE started (taker-only)")

        asyncio.create_task(self._chain_sync_loop())

        while self._running:
            try:
                await self._tick()
            except Exception as e:
                logger.error(f"Scalper tick error: {e}", exc_info=True)
                self._err(e)
            self.state.last_heartbeat = time.time()
            self.state.save()
            await asyncio.sleep(1)

    def stop(self):
        self._running = False
        self.state.running = False

    # ---------- Main tick pipeline ----------
    async def _tick(self):
        self.reload_config()

        # 1. Market snapshot
        market, poller = self._active_market()
        if not market:
            self.state.current_slug = None
            return
        self._refresh_market_state(market, poller)

        # 2. Session transition
        await self._maybe_handle_session_transition(market)

        # 3. Model
        self._update_model()

        # 4. Poll pending order
        if self.state.pending_order_id:
            await self._poll_pending()

        # 5. Mark position
        self._mark_position()

        # 6. If disabled — monitoring only
        if not self.config.enabled:
            return

        # 7. Daily caps
        if self.state.pnl_today <= -self.config.max_loss_per_day:
            self.state.last_skip_reason = "daily loss cap"
            return
        if self.state.trades_today >= self.config.max_trades_per_day:
            self.state.last_skip_reason = "daily trade cap"
            return

        # 8. Vol regime
        if self.state.vol_regime != "OK":
            self.state.last_skip_reason = f"vol regime {self.state.vol_regime}"
            return

        # 9. Still pending — wait
        if self.state.pending_order_id:
            return

        # 10. End of session — flatten
        if self.state.time_left <= self.config.stop_before:
            if self.state.position_side:
                await self._submit_exit("session ending", force=True)
            return

        # 11. Warm-up
        if self.state.session_elapsed < self.config.start_after:
            return

        # 12. Model readiness
        if self.state.sigma is None or self.state.p_session is None:
            self.state.last_skip_reason = "model warming up"
            return

        # 13. Decide
        if self.state.position_side is None:
            await self._maybe_enter()
        else:
            await self._maybe_exit()

    # ---------- Market plumbing ----------
    def _active_market(self):
        if self.config.market_type == "15m":
            return self.finder.current_15m, self.poller_15m
        return self.finder.current_5m, self.poller_5m

    def _refresh_market_state(self, market, poller):
        snap = poller.snapshot() if poller else {}
        self.state.current_slug = market["slug"]
        self.state.current_up_token = market.get("up_token_id")
        self.state.current_down_token = market.get("down_token_id")
        self.state.current_btc = self.chainlink.price
        self.state.current_up_mid = snap.get("up_mid")
        self.state.current_down_mid = snap.get("down_mid")
        self.state.current_up_bid = snap.get("up_bid")
        self.state.current_up_ask = snap.get("up_ask")
        self.state.current_down_bid = snap.get("down_bid")
        self.state.current_down_ask = snap.get("down_ask")
        self.state.current_spread_up = snap.get("spread_up")
        self.state.current_spread_down = snap.get("spread_down")

        now = int(time.time())
        self.state.session_elapsed = max(0, now - market["ts_start"])
        self.state.time_left = max(0, market["ts_end"] - now)

    async def _maybe_handle_session_transition(self, market):
        slug = market["slug"]
        if slug == self._tracked_slug:
            return

        # Flatten stale position from previous session
        if self.state.position_side and self._tracked_slug:
            await self._submit_exit("new session started", force=True)

        if (self._tracked_slug and self.config.enabled
                and self.state.trades_in_session == 0):
            self.state.skipped += 1

        self._tracked_slug = slug
        self.state.current_btc_open = self.chainlink.price
        self.state.trades_in_session = 0
        self.state.last_trade_ts = 0.0
        self.ewma = EWMAWithMomentum(
            lambda_=self.config.ewma_lambda,
            min_samples=self.config.ewma_min_samples,
        )
        self._log(f"New {self.config.market_type} window: {slug}")

    def _update_model(self):
        if self.chainlink.price:
            self.ewma.update(self.chainlink.price)

        sigma = self.ewma.get_sigma()
        sigma_ann = self.ewma.get_sigma_annualized()
        self.state.sigma = sigma
        self.state.sigma_annualized = sigma_ann
        self.state.momentum = self.ewma.momentum()
        self.state.momentum_z = (
            (self.state.momentum / sigma) if (sigma and sigma > 0) else None
        )

        if sigma_ann is None:
            self.state.vol_regime = "NO_DATA"
        elif sigma_ann > self.config.max_sigma_ann:
            self.state.vol_regime = "EXTREME_VOL"
        elif sigma_ann < self.config.min_sigma_ann:
            self.state.vol_regime = "DEAD_MARKET"
        else:
            self.state.vol_regime = "OK"

        if (self.chainlink.price and self.state.current_btc_open
                and self.state.time_left > 0 and sigma):
            try:
                if self.chainlink.price == self.state.current_btc_open:
                    self.state.p_session = 0.5
                else:
                    d2 = math.log(self.chainlink.price / self.state.current_btc_open) / (
                        sigma * math.sqrt(self.state.time_left)
                    )
                    self.state.p_session = norm_cdf(d2)
            except (ValueError, ZeroDivisionError):
                self.state.p_session = None
        else:
            self.state.p_session = None

    def _mark_position(self):
        if not self.state.position_side or not self.state.position_fill_price:
            self.state.position_current_bid = None
            self.state.position_unrealized_pct = None
            return
        bid = (self.state.current_up_bid if self.state.position_side == "Up"
               else self.state.current_down_bid)
        if bid and bid > 0:
            self.state.position_current_bid = bid
            self.state.position_unrealized_pct = (
                (bid - self.state.position_fill_price) / self.state.position_fill_price
            )

    # ---------- Entry decision ----------
    async def _maybe_enter(self):
        if time.time() - self.state.last_trade_ts < self.config.cooldown:
            return
        if self.state.trades_in_session >= self.config.max_trades_per_session:
            return

        P_s = self.state.p_session
        if P_s is None:
            return

        # Side
        if P_s >= self.config.p_entry_min:
            side = "Up"
            ask = self.state.current_up_ask
            bid = self.state.current_up_bid
            spread = self.state.current_spread_up
            token = self.state.current_up_token
            p_model = P_s
        elif (1 - P_s) >= self.config.p_entry_min:
            side = "Down"
            ask = self.state.current_down_ask
            bid = self.state.current_down_bid
            spread = self.state.current_spread_down
            token = self.state.current_down_token
            p_model = 1 - P_s
        else:
            self.state.last_skip_reason = f"P_session {P_s:.2f} neutral"
            return

        # F1: spread gates
        if ask is None or bid is None or spread is None or ask <= 0 or bid <= 0:
            self.state.last_skip_reason = "no book data"
            return
        if spread > self.config.max_spread:
            self.state.last_skip_reason = f"spread {spread:.3f} > {self.config.max_spread}"
            return
        mid = (ask + bid) / 2
        half_spread = ask - mid
        if half_spread > self.config.max_half_spread:
            self.state.last_skip_reason = f"half {half_spread:.3f} > {self.config.max_half_spread}"
            return

        # F2: price window on ask (taker pays ask)
        if ask < self.config.price_min or ask > self.config.price_max:
            self.state.last_skip_reason = f"ask {ask:.3f} outside band"
            return

        # F3: edge AFTER taker cost
        edge = p_model - ask
        if edge < self.config.entry_edge:
            self.state.last_skip_reason = f"edge {edge:+.3f} < {self.config.entry_edge}"
            return

        # F4: BTC momentum must confirm side
        mz = self.state.momentum_z
        if mz is None:
            self.state.last_skip_reason = "no momentum"
            return
        if side == "Up" and mz < self.config.momentum_z_min:
            self.state.last_skip_reason = f"mom_z {mz:+.2f} not Up"
            return
        if side == "Down" and mz > -self.config.momentum_z_min:
            self.state.last_skip_reason = f"mom_z {mz:+.2f} not Down"
            return

        await self._submit_entry(side, ask, token, edge, mid, p_model)

    async def _submit_entry(self, side, ask, token, edge, mid, p_model):
        shares = self.config.trade_size
        trade = {
            "slug": self.state.current_slug,
            "side": side,
            "order_type": "taker",
            "intended_price": round(ask, 3),
            "entry_mid": round(mid, 4),
            "entry_ask": round(ask, 4),
            "shares": shares,
            "edge_at_submit": round(edge, 4),
            "p_session_at_submit": round(self.state.p_session or 0, 4),
            "p_model": round(p_model, 4),
            "sigma": round(self.state.sigma or 0, 8),
            "momentum_z": round(self.state.momentum_z or 0, 3),
            "btc_at_submit": self.state.current_btc,
            "submitted_at": time.time(),
            "paper": self.config.paper_mode,
            "status": "pending_entry",
        }

        if self.config.paper_mode:
            # Paper: FOK simulation at ask
            trade.update({
                "fill_price": round(ask, 3),
                "fill_size": shares,
                "filled_at": time.time(),
                "status": "open",
            })
            self._current_open_trade = trade
            self.state.position_side = side
            self.state.position_qty = shares
            self.state.position_fill_price = ask
            self.state.position_entered_at = time.time()
            self.state.trades_in_session += 1
            self.state.last_trade_ts = time.time()
            self._save_trade(trade)
            self._log(f"[PAPER] BUY {side} {shares} @ ${ask:.3f} "
                      f"(edge={edge:+.3f} P={p_model:.2f})")
            return

        # LIVE submit
        try:
            from bot.order_executor import submit_order
            result = await submit_order({
                "slug": self.state.current_slug,
                "side": "BUY",
                "price": round(ask, 3),
                "shares": shares,
                "order_type": "taker",
                "token_id": token,
            }, self.config)
            order_id = result.get("order_id")
            if not order_id:
                trade["status"] = "error"
                trade["error"] = "no order_id"
                trade["submit_result"] = str(result)[:300]
                self._save_trade(trade)
                self._log("FOK BUY: no order_id in response")
                return

            trade["order_id"] = order_id
            trade["submit_result"] = str(result)[:300]
            self.state.pending_order_id = order_id
            self.state.pending_intent = f"ENTER_{side}"
            self.state.pending_side = "BUY"
            self.state.pending_price = round(ask, 3)
            self.state.pending_shares = shares
            self.state.pending_token = token
            self.state.pending_submitted_ts = time.time()
            self._current_open_trade = trade
            self._save_trade(trade)
            self._log(f"FOK BUY {side} {shares} @ ${ask:.3f} → {order_id[:10]}… "
                      f"(edge={edge:+.3f})")
        except Exception as e:
            trade["status"] = "error"
            trade["error"] = str(e)[:200]
            self._save_trade(trade)
            self._err(e)
            self.state.last_trade_ts = time.time()
            self._log(f"FOK BUY failed: {str(e)[:80]}")

    # ---------- Exit decision ----------
    async def _maybe_exit(self):
        if self.state.position_unrealized_pct is None:
            return

        P_s = self.state.p_session or 0.5
        u = self.state.position_unrealized_pct
        reason = None

        if u <= self.config.stop_loss:
            reason = f"stop loss {u*100:+.1f}%"
        elif u >= self.config.exit_profit:
            reason = f"take profit {u*100:+.1f}%"
        elif self.state.position_side == "Up" and P_s < self.config.reversal_p_flip:
            reason = f"session reversal P={P_s:.2f}"
        elif self.state.position_side == "Down" and P_s > (1 - self.config.reversal_p_flip):
            reason = f"session reversal P={P_s:.2f}"

        if reason:
            await self._submit_exit(reason)

    async def _submit_exit(self, reason: str, force: bool = False):
        side = self.state.position_side
        qty = self.state.position_qty
        if not side or not qty:
            return

        bid = (self.state.current_up_bid if side == "Up"
               else self.state.current_down_bid)
        token = (self.state.current_up_token if side == "Up"
                 else self.state.current_down_token)

        if not bid or bid <= 0 or not token:
            if not force:
                self._log(f"Cannot exit: no bid data ({reason})")
                return
            bid = 0.01

        trade = self._current_open_trade
        if trade is None:
            trade = {
                "slug": self.state.current_slug,
                "side": side,
                "shares": qty,
                "fill_price": self.state.position_fill_price,
                "entered_at": self.state.position_entered_at or time.time(),
                "submitted_at": self.state.position_entered_at or time.time(),
                "paper": self.config.paper_mode,
                "status": "open",
            }
            self._current_open_trade = trade

        if self.config.paper_mode:
            fill = bid
            pnl = qty * (fill - (self.state.position_fill_price or fill))
            trade.update({
                "exit_price": round(fill, 3),
                "exit_bid": round(bid, 4),
                "exit_reason": reason,
                "exited_at": time.time(),
                "pnl": round(pnl, 4),
                "pnl_pct": round(u_pct(trade.get("fill_price"), fill), 4),
                "won": pnl > 0,
                "status": "settled",
            })
            self._apply_settled(pnl)
            self._save_trade(trade)
            self._log(f"[PAPER] SELL {side} {qty} @ ${fill:.3f} "
                      f"PnL ${pnl:+.3f} ({reason})")
            self._current_open_trade = None
            self._clear_position()
            return

        # LIVE FOK SELL @ bid
        try:
            from bot.order_executor import submit_order
            result = await submit_order({
                "slug": self.state.current_slug,
                "side": "SELL",
                "price": round(bid, 3),
                "shares": qty,
                "order_type": "taker",
                "token_id": token,
            }, self.config)
            order_id = result.get("order_id")
            if not order_id:
                self._log("FOK SELL: no order_id — will retry next tick")
                return
            self.state.pending_order_id = order_id
            self.state.pending_intent = "EXIT"
            self.state.pending_side = "SELL"
            self.state.pending_price = round(bid, 3)
            self.state.pending_shares = qty
            self.state.pending_token = token
            self.state.pending_submitted_ts = time.time()
            trade["exit_order_id"] = order_id
            trade["exit_intended_price"] = round(bid, 3)
            trade["exit_reason"] = reason
            trade["exit_submitted_at"] = time.time()
            self._save_trade(trade)
            self._log(f"FOK SELL {side} {qty} @ ${bid:.3f} → {order_id[:10]}… ({reason})")
        except Exception as e:
            self._err(e)
            self._log(f"FOK SELL failed: {str(e)[:80]} — will retry")

    # ---------- Pending polling ----------
    async def _poll_pending(self):
        order_id = self.state.pending_order_id
        if not order_id:
            return
        if self.config.paper_mode:
            self._clear_pending()
            return

        try:
            from bot.order_executor import get_order_status, cancel_order
            info = await get_order_status(order_id, self.config)
        except Exception as e:
            self._err(e)
            return

        filled = bool(info.get("filled"))
        status_str = (info.get("order_status") or "").upper()
        size_matched = float(info.get("size_matched") or 0)
        terminal = status_str in {"FILLED", "CANCELED", "CANCELLED", "EXPIRED", "KILLED"}

        if filled or (terminal and size_matched > 0):
            avg_price = self.state.pending_price or 0
            intent = self.state.pending_intent or ""
            size = size_matched or self.state.pending_shares or 0
            if intent.startswith("ENTER_"):
                await self._on_entry_filled(size, avg_price, intent.replace("ENTER_", ""))
            elif intent == "EXIT":
                await self._on_exit_filled(size, avg_price)
            self._clear_pending()
            return

        if terminal:
            self._log(f"FOK not filled ({status_str}) — reality unchanged")
            self._clear_pending()
            return

        # Non-terminal + timeout
        age = time.time() - (self.state.pending_submitted_ts or time.time())
        if age > self.config.pending_timeout:
            try:
                from bot.order_executor import cancel_order
                await cancel_order(order_id, self.config)
            except Exception as e:
                self._err(e)
            self._log(f"Pending {order_id[:10]}… timed out — cancelled")
            self._clear_pending()

    def _clear_pending(self):
        self.state.pending_order_id = None
        self.state.pending_intent = None
        self.state.pending_side = None
        self.state.pending_price = None
        self.state.pending_shares = None
        self.state.pending_token = None
        self.state.pending_submitted_ts = None

    def _clear_position(self):
        self.state.position_side = None
        self.state.position_qty = 0
        self.state.position_fill_price = None
        self.state.position_entered_at = None
        self.state.position_current_bid = None
        self.state.position_unrealized_pct = None

    async def _on_entry_filled(self, size, price, side):
        self.state.position_side = side
        self.state.position_qty = size
        self.state.position_fill_price = price
        self.state.position_entered_at = time.time()
        self.state.trades_in_session += 1
        self.state.last_trade_ts = time.time()
        if self._current_open_trade:
            self._current_open_trade.update({
                "fill_price": round(price, 4),
                "fill_size": size,
                "filled_at": time.time(),
                "status": "open",
            })
            self._save_trade(self._current_open_trade)
        self._log(f"ENTRY FILLED {side} {size} @ ${price:.3f}")

    async def _on_exit_filled(self, size, price):
        fill_entry = self.state.position_fill_price or price
        pnl = size * (price - fill_entry)
        if self._current_open_trade:
            self._current_open_trade.update({
                "exit_price": round(price, 4),
                "exit_fill_size": size,
                "exited_at": time.time(),
                "pnl": round(pnl, 4),
                "pnl_pct": round(u_pct(fill_entry, price), 4),
                "won": pnl > 0,
                "status": "settled",
            })
            self._save_trade(self._current_open_trade)
        self._apply_settled(pnl)
        self._log(f"EXIT FILLED {self.state.position_side} {size} @ ${price:.3f} "
                  f"PnL ${pnl:+.3f}")
        self._current_open_trade = None
        self._clear_position()

    def _apply_settled(self, pnl: float):
        self.state.bank += pnl
        self.state.total_pnl += pnl
        self.state.pnl_today += pnl
        self.state.total_trades += 1
        self.state.trades_today += 1
        if pnl > 0:
            self.state.wins += 1
        else:
            self.state.losses += 1

    # ---------- Persistence ----------
    def _save_trade(self, trade: dict):
        trades = []
        if os.path.exists(TRADES_FILE):
            try:
                with open(TRADES_FILE) as f:
                    trades = json.load(f)
            except Exception:
                pass
        key = trade.get("submitted_at")
        updated = False
        for i, t in enumerate(trades):
            if (t.get("slug") == trade.get("slug")
                    and t.get("submitted_at") == key
                    and t.get("side") == trade.get("side")):
                trades[i] = trade
                updated = True
                break
        if not updated:
            trades.append(trade)
        trades = trades[-1000:]
        with open(TRADES_FILE, "w") as f:
            json.dump(trades, f, indent=2)

    # ---------- On-chain sync ----------
    async def _chain_sync_loop(self):
        await asyncio.sleep(5)
        while self._running:
            try:
                await self._sync_from_chain()
            except Exception as e:
                logger.debug(f"chain sync failed: {e}")
            await asyncio.sleep(self.config.chain_sync_interval)

    async def _sync_from_chain(self):
        if self.config.paper_mode:
            return
        funder = os.getenv("FUNDER")
        if not funder:
            return

        async with aiohttp.ClientSession() as session:
            try:
                async with session.get(
                    f"{DATA_API}/positions",
                    params={"user": funder, "sizeThreshold": 0.1},
                    timeout=aiohttp.ClientTimeout(total=10),
                ) as resp:
                    if resp.status == 200:
                        positions = await resp.json()
                        self.state.onchain_positions = [
                            {
                                "asset": p.get("asset"),
                                "size": p.get("size"),
                                "avg_price": p.get("avgPrice"),
                                "market": p.get("title"),
                            }
                            for p in (positions or [])
                            if (p.get("size") or 0) > 0.1
                        ][:20]
            except Exception as e:
                logger.debug(f"positions fetch: {e}")

        self.state.last_chain_sync = time.time()

        # Drift check on current-market position
        if self.state.position_side and self.state.current_up_token:
            expected_token = (self.state.current_up_token if self.state.position_side == "Up"
                              else self.state.current_down_token)
            onchain_qty = 0.0
            for p in self.state.onchain_positions:
                if p.get("asset") == expected_token:
                    try:
                        onchain_qty = float(p.get("size") or 0)
                    except (TypeError, ValueError):
                        pass
                    break
            if abs(onchain_qty - (self.state.position_qty or 0)) > 0.5:
                self._log(
                    f"CHAIN DRIFT: state.qty={self.state.position_qty} "
                    f"onchain={onchain_qty} — aligning"
                )
                if onchain_qty <= 0.5:
                    self._clear_position()
                    self._current_open_trade = None
                else:
                    self.state.position_qty = onchain_qty
