"""Sniper M5 — late-session BTC Up/Down bot.

Idea: trade only in the last 10–35 seconds of each 5-minute session, when
σ·√τ is small enough that P(resolve_up) concentrates strongly around either
0 or 1. The market's ask often lags that concentration, so a GBM-implied
probability sharply exceeds the posted ask → clean edge.

Exit policy: HOLD until on-chain resolve. No exit orders (the holding
window is too short for a sensible stop/flip rule).

Paper mode includes realistic execution slippage:
  • size-based book-walk slippage (bps per share of trade)
  • latency jitter (random bps between decision and fill)
  • occasional adverse-tick event (book moves against us)
  • 2% fee per leg (matches Polymarket taker economics)
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import random
import time
from dataclasses import asdict, dataclass, field
from typing import Any, Dict, Optional

from bot.order_executor import submit_order, cancel_order, get_order_status

logger = logging.getLogger(__name__)

DATA_DIR = "data"
CONFIG_PATH = os.path.join(DATA_DIR, "sniper_m5_config.json")
STATE_PATH = os.path.join(DATA_DIR, "sniper_m5_state.json")
TRADES_PATH = os.path.join(DATA_DIR, "sniper_m5_trades.json")
PREDICTIONS_DIR = os.path.join(DATA_DIR, "sniper_m5_predictions")

SESSION_LEN = 300.0                    # seconds in a 5m session
SECONDS_PER_YEAR = 365.25 * 24 * 3600


# ---------------------------------------------------------------------------
# Config / State
# ---------------------------------------------------------------------------
@dataclass
class SniperM5Config:
    enabled: bool = False
    paper_mode: bool = True

    # Trading window (τ_left in seconds, inclusive)
    entry_window_start: int = 35      # earliest τ_left where we'd consider entering
    entry_window_end: int = 10        # latest τ_left

    # Sizing
    trade_size: int = 5               # shares (integer, avoids Polymarket decimal errors)

    # Gates
    min_abs_z: float = 0.4            # |z-score| ≥ this → probability is meaningful
    min_edge: float = 0.05            # fair_p − ask ≥ this
    min_p: float = 0.62               # fair_p of the chosen side ≥ this
    max_spread: float = 0.05
    price_min: float = 0.15
    price_max: float = 0.85

    # Volatility EWMA (on 1Hz BTC log-returns)
    vol_ewma_lambda: float = 0.94
    vol_ewma_min_samples: int = 20
    min_sigma_ann: float = 0.05
    max_sigma_ann: float = 5.0

    # Session caps
    max_trades_per_session: int = 1

    # Pending order timeout (LIVE)
    pending_timeout: int = 8

    # Paper slippage knobs ---------------------------------------------------
    paper_fee_pct: float = 0.02                # 2% per leg
    paper_slip_bps_per_share: float = 3.0      # depth-based slippage (bps per share traded)
    paper_latency_jitter_bps: float = 8.0      # std of latency-driven half-normal noise
    paper_adverse_event_prob: float = 0.20     # chance of an adverse tick
    paper_adverse_event_bps_min: float = 40.0  # min adverse move if event fires
    paper_adverse_event_bps_max: float = 180.0 # max adverse move

    # LIVE routing (mirrors ScalperLive)
    use_vpn_for_orders: bool = True
    vpn_proxy: str = ""

    # ---- helpers ----------------------------------------------------------
    @classmethod
    def load(cls) -> "SniperM5Config":
        if not os.path.exists(CONFIG_PATH):
            cfg = cls()
            cfg.save()
            return cfg
        try:
            with open(CONFIG_PATH, "r") as f:
                data = json.load(f) or {}
        except Exception:
            data = {}
        allowed = {f.name for f in cls.__dataclass_fields__.values()}
        filtered = {k: v for k, v in data.items() if k in allowed}
        return cls(**filtered)

    def save(self) -> None:
        os.makedirs(DATA_DIR, exist_ok=True)
        with open(CONFIG_PATH, "w") as f:
            json.dump(asdict(self), f, indent=2)


@dataclass
class SniperM5State:
    running: bool = False
    paper_mode: bool = True
    last_error: Optional[str] = None

    # Session
    session_slug: Optional[str] = None
    session_ts_start: Optional[float] = None
    session_ts_end: Optional[float] = None
    session_btc_open: Optional[float] = None
    session_phase: str = "idle"
    trades_this_session: int = 0

    # Position (single-shot)
    position_side: Optional[str] = None       # "up" | "down" | None
    position_qty: float = 0.0
    position_avg_price: float = 0.0           # effective per-share cost (incl. paper fee & slip)
    position_raw_fill_price: float = 0.0      # paper: pre-fee fill price, for display
    position_opened_at: Optional[float] = None

    # Pending LIVE order
    pending_order_id: Optional[str] = None
    pending_side: Optional[str] = None
    pending_token_id: Optional[str] = None
    pending_qty: float = 0.0
    pending_submitted_at: Optional[float] = None

    # Last prediction snapshot (for UI)
    last_snapshot: Optional[Dict[str, Any]] = field(default_factory=dict)

    # Stats
    bank: float = 1000.0
    pnl_today: float = 0.0
    pnl_total: float = 0.0
    trades_today: int = 0
    wins_today: int = 0
    losses_today: int = 0

    vol_regime: str = "warmup"
    sigma_annual: Optional[float] = None
    last_update_ts: float = 0.0

    @classmethod
    def load(cls) -> "SniperM5State":
        if not os.path.exists(STATE_PATH):
            return cls()
        try:
            with open(STATE_PATH, "r") as f:
                data = json.load(f) or {}
        except Exception:
            return cls()
        allowed = {f.name for f in cls.__dataclass_fields__.values()}
        filtered = {k: v for k, v in data.items() if k in allowed}
        return cls(**filtered)

    def save(self) -> None:
        os.makedirs(DATA_DIR, exist_ok=True)
        try:
            with open(STATE_PATH, "w") as f:
                json.dump(asdict(self), f, indent=2, default=str)
        except Exception as e:
            logger.warning(f"sniper state save failed: {e}")


# ---------------------------------------------------------------------------
# EWMA volatility (log-return based, annualized). Local copy to stay
# self-contained and independent of Prophet's lifecycle.
# ---------------------------------------------------------------------------
class _EwmaVol:
    def __init__(self, lam: float = 0.94, min_samples: int = 20):
        self.lam = lam
        self.min_samples = min_samples
        self._prev: Optional[float] = None
        self._var: float = 0.0
        self._n: int = 0

    def update(self, price: float) -> None:
        if price is None or price <= 0:
            return
        if self._prev is None:
            self._prev = price
            return
        r = math.log(price / self._prev)
        self._prev = price
        if self._n == 0:
            self._var = r * r
        else:
            self._var = self.lam * self._var + (1 - self.lam) * r * r
        self._n += 1

    def sigma_annual(self) -> Optional[float]:
        if self._n < self.min_samples or self._var <= 0:
            return None
        sigma_per_sec = math.sqrt(self._var)
        return sigma_per_sec * math.sqrt(SECONDS_PER_YEAR)


def _normal_cdf(x: float) -> float:
    """Φ(x) — standard normal CDF via erf."""
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


# ---------------------------------------------------------------------------
# Bot
# ---------------------------------------------------------------------------
class SniperM5Bot:
    """Late-window BTC M5 sniper. Depends only on chainlink price, session
    tracker (for Polymarket CLOB snapshot), and market finder (for token ids)."""

    def __init__(
        self,
        chainlink,
        session_tracker,
        market_finder,
        order_client=None,
    ):
        self.chainlink = chainlink
        self.tracker = session_tracker
        self.finder = market_finder
        self.clob = getattr(session_tracker, "poller", None)
        self.orders = order_client

        self.config = SniperM5Config.load()
        self.state = SniperM5State.load()
        self.vol = _EwmaVol(self.config.vol_ewma_lambda, self.config.vol_ewma_min_samples)

        self._running = False

        os.makedirs(PREDICTIONS_DIR, exist_ok=True)

    # -------------------------------------------------------- trade log helper
    def _log_trade(self, rec: Dict[str, Any]) -> None:
        os.makedirs(DATA_DIR, exist_ok=True)
        try:
            if os.path.exists(TRADES_PATH):
                with open(TRADES_PATH, "r") as f:
                    data = json.load(f) or []
            else:
                data = []
        except Exception:
            data = []
        data.append(rec)
        try:
            with open(TRADES_PATH, "w") as f:
                json.dump(data[-500:], f, indent=2)
        except Exception as e:
            logger.warning(f"sniper trade log save failed: {e}")

    # -------------------------------------------------------- paper slippage
    def _paper_fill_price(self, ask: float, qty: float) -> Dict[str, float]:
        """Simulate a realistic paper taker fill.

        Returns dict with:
          raw_price: pre-fee fill price (ask + slippage)
          fee: absolute USDC fee on the leg
          effective_px: (raw_price*qty + fee) / qty — what we really paid per share
          slip_bps: total slippage in bps (for diagnostics)
        """
        cfg = self.config
        # size-based slippage (linear in qty): bigger orders eat through book
        size_bps = cfg.paper_slip_bps_per_share * max(0.0, qty)
        # latency jitter: half-normal (always adverse, cost-only)
        lat_bps = abs(random.gauss(0, cfg.paper_latency_jitter_bps))
        # occasional adverse event
        adverse_bps = 0.0
        if random.random() < cfg.paper_adverse_event_prob:
            adverse_bps = random.uniform(
                cfg.paper_adverse_event_bps_min, cfg.paper_adverse_event_bps_max
            )
        slip_bps = size_bps + lat_bps + adverse_bps
        # Price can't exceed $1 (token upper bound); cap it
        raw_price = min(0.999, ask * (1.0 + slip_bps / 1e4))
        fee = raw_price * qty * cfg.paper_fee_pct
        effective_px = (raw_price * qty + fee) / max(qty, 1e-9)
        return {
            "raw_price": raw_price,
            "fee": fee,
            "effective_px": effective_px,
            "slip_bps": slip_bps,
        }

    # -------------------------------------------------------- main prediction
    def _compute_prediction(
        self,
        btc_now: float,
        btc_open: float,
        sigma_ann: Optional[float],
        time_left: float,
    ) -> Optional[Dict[str, float]]:
        """Return {p_up, p_down, z, sigma_tau} for current state, or None."""
        if not btc_now or not btc_open or not sigma_ann or time_left <= 0:
            return None
        tau_year = time_left / SECONDS_PER_YEAR
        sigma_tau = sigma_ann * math.sqrt(max(tau_year, 1e-12))
        if sigma_tau <= 0:
            return None
        z = math.log(btc_now / btc_open) / sigma_tau
        p_up = _normal_cdf(z)
        return {
            "z": z,
            "sigma_tau": sigma_tau,
            "p_up": p_up,
            "p_down": 1.0 - p_up,
        }

    # -------------------------------------------------------- session handle
    def _session_update(self) -> Dict[str, Any]:
        """Sync state with current session. Returns {slug, ts_start, ts_end, btc_open, time_left}."""
        market = getattr(self.finder, "current_5m", None) if self.finder else None
        if not market:
            self.state.session_phase = "idle"
            return {}
        slug = market.get("slug")
        ts_start = market.get("ts_start")
        ts_end = market.get("ts_end")
        btc_open = getattr(self.tracker, "btc_open", None) if self.tracker else None

        if not slug or not ts_start or not ts_end:
            return {}

        # Rollover: if previous session left an open position, settle it on the
        # pre-rollover btc_open before resetting session state.
        if self.state.session_slug != slug:
            if self.state.position_side and self.state.session_btc_open:
                try:
                    self._settle_position(reason="rollover-settle")
                except Exception:
                    logger.exception("sniper rollover settle")
            self.state.session_slug = slug
            self.state.session_ts_start = ts_start
            self.state.session_ts_end = ts_end
            self.state.session_btc_open = btc_open
            self.state.trades_this_session = 0
        if btc_open and not self.state.session_btc_open:
            self.state.session_btc_open = btc_open

        now = time.time()
        time_left = max(0.0, ts_end - now)
        return {
            "slug": slug, "ts_start": ts_start, "ts_end": ts_end,
            "btc_open": self.state.session_btc_open, "time_left": time_left,
        }

    # -------------------------------------------------------- single tick
    async def _tick(self) -> None:
        self.config = SniperM5Config.load()  # hot-reload
        cfg = self.config
        self.state.paper_mode = cfg.paper_mode
        if not cfg.enabled:
            self.state.session_phase = "off"
            return

        sess = self._session_update()
        if not sess:
            return
        slug = sess["slug"]
        btc_open = sess["btc_open"]
        time_left = sess["time_left"]
        now = time.time()

        btc_now = getattr(self.chainlink, "price", None)
        self.vol.update(btc_now or 0.0)
        sigma_ann = self.vol.sigma_annual()

        # Vol regime for display
        if sigma_ann is None:
            self.state.vol_regime = "warmup"
        elif sigma_ann < cfg.min_sigma_ann:
            self.state.vol_regime = "dead"
        elif sigma_ann > cfg.max_sigma_ann:
            self.state.vol_regime = "storm"
        else:
            self.state.vol_regime = "normal"
        self.state.sigma_annual = sigma_ann

        # Phase for UI
        if time_left <= 1.0:
            self.state.session_phase = "frozen"
        elif time_left <= cfg.entry_window_start:
            self.state.session_phase = "snipe_window"
        else:
            self.state.session_phase = "watch"

        snap = self.clob.snapshot() if self.clob else {}
        pred = self._compute_prediction(btc_now, btc_open, sigma_ann, time_left)

        # Cache last snapshot for UI
        self.state.last_snapshot = {
            "ts": now,
            "btc_now": btc_now,
            "btc_open": btc_open,
            "time_left": round(time_left, 1),
            "sigma_ann": sigma_ann,
            "z": pred.get("z") if pred else None,
            "sigma_tau": pred.get("sigma_tau") if pred else None,
            "p_up": pred.get("p_up") if pred else None,
            "p_down": pred.get("p_down") if pred else None,
            "up_ask": snap.get("up_ask"),
            "down_ask": snap.get("down_ask"),
            "up_bid": snap.get("up_bid"),
            "down_bid": snap.get("down_bid"),
            "spread_up": snap.get("spread_up"),
            "spread_down": snap.get("spread_down"),
        }

        # Poll pending LIVE order first
        if self.state.pending_order_id:
            await self._poll_pending(now)

        # Entry logic — only in the snipe window, no existing position, no pending
        in_window = (cfg.entry_window_end <= time_left <= cfg.entry_window_start)
        can_enter = (
            in_window
            and pred
            and not self.state.position_side
            and not self.state.pending_order_id
            and self.state.trades_this_session < cfg.max_trades_per_session
        )
        if can_enter:
            await self._maybe_snipe(pred, snap, now)

        # Settle on expiry
        if time_left <= 1.0 and self.state.position_side:
            self._settle_position(reason="session-end")

        self.state.last_update_ts = now

    # -------------------------------------------------------- entry decision
    async def _maybe_snipe(self, pred: Dict[str, float], snap: Dict[str, Any], now: float) -> None:
        cfg = self.config
        p_up = pred["p_up"]
        p_down = pred["p_down"]
        z = pred["z"]

        # Which side is "our" side (higher probability)?
        if p_up >= p_down:
            side = "up"
            p_our = p_up
            ask = snap.get("up_ask")
            spread = snap.get("spread_up") or 0.0
        else:
            side = "down"
            p_our = p_down
            ask = snap.get("down_ask")
            spread = snap.get("spread_down") or 0.0

        # Gates
        if ask is None:
            return
        gates = {
            "abs_z": abs(z) >= cfg.min_abs_z,
            "p_min": p_our >= cfg.min_p,
            "edge": (p_our - ask) >= cfg.min_edge,
            "spread": spread <= cfg.max_spread,
            "price_band": cfg.price_min <= ask <= cfg.price_max,
        }
        if not all(gates.values()):
            return

        qty = max(1, int(round(cfg.trade_size)))
        edge = p_our - ask

        if cfg.paper_mode:
            fill = self._paper_fill_price(ask, qty)
            self.state.position_side = side
            self.state.position_qty = qty
            self.state.position_raw_fill_price = fill["raw_price"]
            self.state.position_avg_price = fill["effective_px"]
            self.state.position_opened_at = now
            self.state.trades_today += 1
            self.state.trades_this_session += 1
            logger.info(
                f"[PAPER SNIPER] BUY {side.upper()} x{qty} @ ${fill['raw_price']:.3f} "
                f"(eff ${fill['effective_px']:.3f}, slip {fill['slip_bps']:.0f}bps, "
                f"fee ${fill['fee']:.3f}) | z={z:+.2f} p={p_our:.2f} edge=+{edge:.3f}"
            )
            self._log_trade({
                "ts": now,
                "kind": "entry",
                "side": side,
                "qty": qty,
                "price": fill["raw_price"],
                "effective_price": fill["effective_px"],
                "slip_bps": fill["slip_bps"],
                "fee": fill["fee"],
                "p_our": p_our,
                "z": z,
                "edge": edge,
                "ask": ask,
                "time_left": self.state.last_snapshot.get("time_left"),
                "btc_now": self.state.last_snapshot.get("btc_now"),
                "btc_open": self.state.last_snapshot.get("btc_open"),
                "slug": self.state.session_slug,
                "mode": "paper",
            })
            self.state.save()
            return

        # --- LIVE ---
        market = getattr(self.finder, "current_5m", None) or {}
        token_id = market.get(f"{side}_token_id")
        if not token_id:
            self.state.last_error = "LIVE snipe: no token_id"
            return
        try:
            result = await submit_order({
                "slug": self.state.session_slug,
                "side": "BUY",
                "price": round(ask, 3),
                "shares": int(qty),
                "order_type": "taker",
                "token_id": token_id,
            }, cfg)
        except Exception as e:
            self.state.last_error = f"LIVE submit failed: {e}"
            logger.exception("sniper live submit")
            return
        if not result or not result.get("ok"):
            self.state.last_error = f"LIVE submit rejected: {result}"
            return
        order_id = result.get("order_id")
        self.state.pending_order_id = order_id
        self.state.pending_side = side
        self.state.pending_token_id = token_id
        self.state.pending_qty = qty
        self.state.pending_submitted_at = now
        self.state.last_error = None
        logger.info(f"[LIVE SNIPER] submit BUY {side.upper()} x{qty} @ ${ask:.3f} id={order_id}")
        self._log_trade({
            "ts": now,
            "kind": "submit",
            "side": side,
            "qty": qty,
            "ask": ask,
            "p_our": p_our,
            "z": z,
            "edge": edge,
            "order_id": order_id,
            "slug": self.state.session_slug,
            "mode": "live",
        })
        self.state.save()

    # -------------------------------------------------------- LIVE pending poll
    async def _poll_pending(self, now: float) -> None:
        order_id = self.state.pending_order_id
        if not order_id:
            return
        age = now - (self.state.pending_submitted_at or now)
        try:
            status = await get_order_status(order_id, self.config)
        except Exception as e:
            if age > self.config.pending_timeout:
                logger.warning(f"[LIVE SNIPER] pending poll failed ({e}), timing out")
                await self._cancel_pending("timeout-after-poll-error")
            return
        st = (status or {}).get("status", "").upper()
        if st in ("FILLED", "MATCHED"):
            filled_qty = float((status or {}).get("filled_qty", self.state.pending_qty))
            avg_px = float((status or {}).get("avg_price", 0.0))
            self.state.position_side = self.state.pending_side
            self.state.position_qty = filled_qty
            self.state.position_avg_price = avg_px
            self.state.position_raw_fill_price = avg_px
            self.state.position_opened_at = now
            self.state.trades_today += 1
            self.state.trades_this_session += 1
            self._log_trade({
                "ts": now, "kind": "entry",
                "side": self.state.pending_side, "qty": filled_qty,
                "price": avg_px, "effective_price": avg_px,
                "slip_bps": 0.0, "fee": 0.0,
                "slug": self.state.session_slug, "mode": "live",
            })
            logger.info(f"[LIVE SNIPER] FILLED {self.state.pending_side.upper()} x{filled_qty} @ ${avg_px:.3f}")
            self._clear_pending()
        elif st in ("CANCELED", "EXPIRED", "REJECTED"):
            logger.info(f"[LIVE SNIPER] pending {st}")
            self._clear_pending()
        elif age > self.config.pending_timeout:
            await self._cancel_pending("timeout")

    async def _cancel_pending(self, why: str) -> None:
        order_id = self.state.pending_order_id
        if not order_id:
            return
        try:
            await cancel_order(order_id, self.config)
        except Exception as e:
            logger.warning(f"cancel_order failed ({why}): {e}")
        self._clear_pending()

    def _clear_pending(self) -> None:
        self.state.pending_order_id = None
        self.state.pending_side = None
        self.state.pending_token_id = None
        self.state.pending_qty = 0.0
        self.state.pending_submitted_at = None

    # -------------------------------------------------------- settle
    def _settle_position(self, reason: str) -> None:
        side = self.state.position_side
        qty = self.state.position_qty
        if not side or not qty:
            return
        btc_now = getattr(self.chainlink, "price", None)
        btc_open = self.state.session_btc_open
        if not btc_now or not btc_open:
            logger.warning("sniper settle skipped: no btc price")
            return
        won_up = btc_now > btc_open
        is_win = (side == "up" and won_up) or (side == "down" and not won_up)
        entry_px = self.state.position_avg_price
        payout_per_share = 1.0 if is_win else 0.0
        pnl = (payout_per_share - entry_px) * qty

        self.state.bank += pnl
        self.state.pnl_today += pnl
        self.state.pnl_total += pnl
        if is_win:
            self.state.wins_today += 1
        else:
            self.state.losses_today += 1

        mode = "paper" if self.config.paper_mode else "live"
        logger.info(
            f"[SNIPER {mode.upper()}] settle {side.upper()} "
            f"{'WIN' if is_win else 'LOSS'} pnl={pnl:+.3f} (entry ${entry_px:.3f} → ${payout_per_share})"
        )
        self._log_trade({
            "ts": time.time(),
            "kind": "settle",
            "side": side,
            "qty": qty,
            "entry_price": entry_px,
            "raw_fill_price": self.state.position_raw_fill_price,
            "exit_price": payout_per_share,
            "pnl": pnl,
            "pnl_pct": (payout_per_share - entry_px) / entry_px if entry_px else 0.0,
            "reason": "WIN" if is_win else "LOSS",
            "settle_reason": reason,
            "slug": self.state.session_slug,
            "mode": mode,
        })
        self.state.position_side = None
        self.state.position_qty = 0.0
        self.state.position_avg_price = 0.0
        self.state.position_raw_fill_price = 0.0
        self.state.position_opened_at = None
        self.state.save()

    # -------------------------------------------------------- runner
    async def run(self) -> None:
        self._running = True
        self.state.running = True
        logger.info("Sniper M5 bot started")
        while self._running:
            try:
                await self._tick()
            except Exception as e:
                self.state.last_error = f"tick error: {e}"
                logger.exception("sniper tick")
            self.state.save()
            await asyncio.sleep(1.0)

    def stop(self) -> None:
        self._running = False
        self.state.running = False
