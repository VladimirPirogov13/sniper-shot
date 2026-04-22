"""Prophet BTC M5 — predictor + trader for 5-minute BTC binary options.

Architecture (v1):
  - 1 Hz tick driven by the collector's clob_poller + chainlink feed.
  - Each tick builds a feature vector and computes a blended P(Up) via
    bot/prophet_model.py. Every prediction is persisted to
    data/prophet_predictions/<slug>.jsonl for offline calibration.
  - Session is partitioned into 4 phases (observe / main / revise / frozen).
    The bot acts only in `main` and `revise`.
  - Continuous-revise trading: one position at a time, but can flip on
    strong reversal signals inside `revise` phase.
  - Taker-only FOK orders (no resting maker orders).
  - LIVE/paper toggle with no password (user wants it hot from day 1 for
    controlled real-size experiments — paper is still the default).

This bot is fully isolated from scalper_live: distinct state, config, trade
log, and API namespace (`/api/prophet/btc/m5/*`).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Optional

from bot.prophet_model import (
    blended_p_up,
    feat_basis,
    feat_btc_imbalance,
    feat_cvd_normalized,
    feat_funding_rate,
    feat_pm_depth_imbalance,
)

logger = logging.getLogger(__name__)


# -----------------------------------------------------------------------------
# Paths
# -----------------------------------------------------------------------------

CONFIG_PATH = "data/prophet_btc_m5_config.json"
STATE_PATH = "data/prophet_btc_m5_state.json"
TRADES_PATH = "data/prophet_btc_m5_trades.json"
PREDICTIONS_DIR = "data/prophet_predictions"
SESSION_LEN = 300  # seconds

FEATURE_NAMES = [
    "btc_imbalance",
    "btc_cvd",
    "funding_rate",
    "basis",
    "pm_depth",
]

EXIT_MODES = ("hold", "tp_sl", "flip", "hybrid")


# -----------------------------------------------------------------------------
# Config & state dataclasses
# -----------------------------------------------------------------------------

@dataclass
class ProphetConfig:
    # --- Global switches ------------------------------------------------------
    enabled: bool = True
    paper_mode: bool = True       # LIVE toggle available; paper is default

    # --- Sizing & capital -----------------------------------------------------
    trade_size: float = 5.0        # USDC per entry (real orders or paper)
    capital: float = 1000.0
    max_loss_per_day: float = 30.0
    max_trades_per_day: int = 120
    max_trades_per_session: int = 3

    # --- Gates ---------------------------------------------------------------
    entry_edge_min: float = 0.04   # fair_p − ask must exceed this
    p_entry_min: float = 0.58
    max_spread: float = 0.03
    price_min: float = 0.20
    price_max: float = 0.80
    # Min. |btc_now/btc_open − 1| required to enter, as a fraction.
    # Blocks trades when BTC is hugging the session's open price (near coin-flip zone).
    # Example: 0.0005 ≈ 0.05% ≈ ±$50 at $100k BTC.
    min_target_delta: float = 0.0005

    # --- Model toggles & weights ---------------------------------------------
    use_btc_imbalance: bool = True
    use_btc_cvd: bool = True
    use_funding_rate: bool = False
    use_basis: bool = False
    use_pm_depth: bool = True
    w_btc_imbalance: float = 0.6
    w_btc_cvd: float = 0.5
    w_funding_rate: float = 0.3
    w_basis: float = 0.3
    w_pm_depth: float = 0.4

    # --- EWMA vol ------------------------------------------------------------
    ewma_lambda: float = 0.94
    ewma_min_samples: int = 15

    # --- EWMA smoothing of the blended P(Up) --------------------------------
    # Damps tick-by-tick jitter of gate checks (p_entry_min, flip_p_threshold,
    # early_exit_p). Applied AFTER model blend, BEFORE any gate/decision.
    # Raw p is still available as p_base (GBM-only) in the prediction record.
    # lam=0.88 at 1Hz → halflife ≈ 5.4s; lam=0.94 → ≈11s; lam=0.80 → ≈3s.
    p_ewma_enabled: bool = True
    p_ewma_lambda: float = 0.88
    min_sigma_ann: float = 0.01
    max_sigma_ann: float = 3.0

    # --- Phases --------------------------------------------------------------
    phase_observe_end: int = 60     # 0..60s observe only
    phase_main_end: int = 180       # 60..180s main entries
    phase_revise_end: int = 240     # 180..240s revise allowed
    # 240..300s frozen (no action)

    # --- Exit behaviour ------------------------------------------------------
    exit_mode: str = "hybrid"       # hold | tp_sl | flip | hybrid
    tp_pct: float = 0.06            # +6% price move on the option
    sl_pct: float = 0.10            # -10% price move
    flip_p_threshold: float = 0.45  # flip if P(our side) drops below this
    early_exit_p: float = 0.30      # in hybrid mode, close if P drops below
    min_hold_seconds: int = 15      # don't flip faster than this

    # --- Pending order timeout -----------------------------------------------
    pending_timeout: int = 10

    # --- LIVE routing (mirrors ScalperLive) ----------------------------------
    use_vpn_for_orders: bool = True
    vpn_proxy: str = ""

    # --- Chain sync ----------------------------------------------------------
    chain_sync_interval: int = 60

    # --- Calibration knobs ---------------------------------------------------
    calibration_lookback: int = 30

    @classmethod
    def load(cls) -> "ProphetConfig":
        if not os.path.exists(CONFIG_PATH):
            cfg = cls()
            cfg.save()
            return cfg
        try:
            with open(CONFIG_PATH, "r") as f:
                data = json.load(f) or {}
        except Exception:
            return cls()
        allowed = {f.name for f in cls.__dataclass_fields__.values()}
        return cls(**{k: v for k, v in data.items() if k in allowed})

    def save(self) -> None:
        os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)
        with open(CONFIG_PATH, "w") as f:
            json.dump(asdict(self), f, indent=2)

    def toggles(self) -> Dict[str, bool]:
        return {
            "btc_imbalance": self.use_btc_imbalance,
            "btc_cvd": self.use_btc_cvd,
            "funding_rate": self.use_funding_rate,
            "basis": self.use_basis,
            "pm_depth": self.use_pm_depth,
        }

    def weights(self) -> Dict[str, float]:
        return {
            "btc_imbalance": self.w_btc_imbalance,
            "btc_cvd": self.w_btc_cvd,
            "funding_rate": self.w_funding_rate,
            "basis": self.w_basis,
            "pm_depth": self.w_pm_depth,
        }


@dataclass
class ProphetState:
    running: bool = False
    paper_mode: bool = True
    bank: float = 1000.0

    # Session
    session_slug: Optional[str] = None
    session_ts_start: Optional[float] = None
    session_btc_open: Optional[float] = None
    session_phase: str = "idle"     # idle | observe | main | revise | frozen

    # Position
    position_side: Optional[str] = None  # "up" | "down"
    position_qty: float = 0.0
    position_avg_price: float = 0.0
    position_opened_at: Optional[float] = None
    pending_order_id: Optional[str] = None
    pending_intent: Optional[str] = None  # "entry" | "exit"
    pending_side: Optional[str] = None
    pending_submitted_at: Optional[float] = None
    pending_price: Optional[float] = None
    pending_qty: Optional[float] = None
    pending_token_id: Optional[str] = None

    # Last prediction (for dashboard)
    last_prediction: Optional[Dict[str, Any]] = None

    # Counters
    trades_today: int = 0
    trades_this_session: int = 0
    pnl_today: float = 0.0
    pnl_total: float = 0.0
    brier_running_sum: float = 0.0
    brier_running_n: int = 0

    # Diagnostics
    last_error: Optional[str] = None
    last_update_ts: float = 0.0
    vol_regime: str = "warmup"
    sigma_annual: Optional[float] = None

    @classmethod
    def load(cls) -> "ProphetState":
        if not os.path.exists(STATE_PATH):
            return cls()
        try:
            with open(STATE_PATH, "r") as f:
                data = json.load(f) or {}
        except Exception:
            return cls()
        allowed = {f.name for f in cls.__dataclass_fields__.values()}
        return cls(**{k: v for k, v in data.items() if k in allowed})

    def save(self) -> None:
        os.makedirs(os.path.dirname(STATE_PATH), exist_ok=True)
        with open(STATE_PATH, "w") as f:
            json.dump(asdict(self), f, indent=2)


# -----------------------------------------------------------------------------
# EWMA volatility tracker (log-return based, annualized)
# -----------------------------------------------------------------------------

class EwmaVol:
    """Log-return EWMA variance → annualized sigma. 1 Hz ticks assumed."""

    SECONDS_PER_YEAR = 365 * 24 * 3600

    def __init__(self, lam: float = 0.94, min_samples: int = 15):
        self.lam = lam
        self.min_samples = min_samples
        self._prev_price: Optional[float] = None
        self._var: float = 0.0
        self._n: int = 0

    def update(self, price: float) -> None:
        if price is None or price <= 0:
            return
        if self._prev_price is None:
            self._prev_price = price
            return
        import math
        r = math.log(price / self._prev_price)
        self._prev_price = price
        if self._n == 0:
            self._var = r * r
        else:
            self._var = self.lam * self._var + (1 - self.lam) * r * r
        self._n += 1

    def sigma_annual(self) -> Optional[float]:
        if self._n < self.min_samples or self._var <= 0:
            return None
        import math
        sigma_per_sec = math.sqrt(self._var)
        return sigma_per_sec * math.sqrt(self.SECONDS_PER_YEAR)

    def samples(self) -> int:
        return self._n


# -----------------------------------------------------------------------------
# Bot
# -----------------------------------------------------------------------------

class ProphetBtcM5Bot:
    """Prophet bot for the BTC 5-minute binary markets."""

    def __init__(self, chainlink, session_tracker, market_finder,
                 binance_extras=None, order_client=None):
        """
        Args:
            chainlink: price feed with `.price` property (authoritative BTC spot)
            session_tracker: exposes `.poller` (ClobPoller) and `.btc_open`
            market_finder: exposes `.current_5m` dict (slug, ts_start, ts_end, tokens)
            binance_extras: optional BinanceExtras collector
            order_client: optional CLOB order client (not required for paper)
        """
        self.chainlink = chainlink
        self.tracker = session_tracker
        self.clob = getattr(session_tracker, "poller", None)
        self.finder = market_finder
        self.extras = binance_extras
        self.orders = order_client

        self.config = ProphetConfig.load()
        self.state = ProphetState.load()
        self.vol = EwmaVol(self.config.ewma_lambda, self.config.ewma_min_samples)

        self._running = False
        self._last_chain_sync = 0.0
        self._last_flip_ts = 0.0
        self._current_pred_file: Optional[str] = None
        self._current_pred_handle = None

        # EWMA-smoothed P(Up), re-seeded each session.
        self._p_smoothed: Optional[float] = None
        self._p_smoothed_slug: Optional[str] = None

        os.makedirs(PREDICTIONS_DIR, exist_ok=True)

    # ------------------------------------------------------------------ helpers
    def _log_trade(self, record: Dict[str, Any]) -> None:
        """Append a trade record (entry / exit / settle) to the trades file.

        The file is a JSON array kept reasonably small by trimming to the last
        500 records on every write. Good enough for the dashboard.
        """
        try:
            existing = []
            if os.path.exists(TRADES_PATH):
                try:
                    with open(TRADES_PATH, "r") as f:
                        existing = json.load(f) or []
                except Exception:
                    existing = []
            record.setdefault("ts", time.time())
            existing.append(record)
            if len(existing) > 500:
                existing = existing[-500:]
            os.makedirs(os.path.dirname(TRADES_PATH), exist_ok=True)
            with open(TRADES_PATH, "w") as f:
                json.dump(existing, f, indent=None)
        except Exception as e:
            logger.debug(f"trade log write failed: {e}")

    def _log_prediction(self, slug: str, record: Dict[str, Any]) -> None:
        """Append one prediction record to the per-session JSONL."""
        if not slug:
            return
        path = os.path.join(PREDICTIONS_DIR, f"{slug}.jsonl")
        try:
            if self._current_pred_file != path:
                if self._current_pred_handle:
                    try:
                        self._current_pred_handle.close()
                    except Exception:
                        pass
                self._current_pred_handle = open(path, "a")
                self._current_pred_file = path
            self._current_pred_handle.write(json.dumps(record) + "\n")
            self._current_pred_handle.flush()
        except Exception as e:
            logger.debug(f"prediction log write failed: {e}")

    def _resolve_phase(self, elapsed: float) -> str:
        if elapsed < self.config.phase_observe_end:
            return "observe"
        if elapsed < self.config.phase_main_end:
            return "main"
        if elapsed < self.config.phase_revise_end:
            return "revise"
        return "frozen"

    def _collect_features(self, snap: Dict[str, Any]) -> Dict[str, float]:
        ex = self.extras.snapshot() if self.extras else {}
        # BTC L2 imbalance
        f_bt_imb = feat_btc_imbalance(ex.get("bid_depth_usd"), ex.get("ask_depth_usd"))
        # CVD
        f_cvd = feat_cvd_normalized(ex.get("cvd_5s_usd") or 0.0, ex.get("volume_60s_usd") or 0.0)
        # Funding
        f_funding = feat_funding_rate(ex.get("funding_rate_8h"))
        # Basis
        f_basis = feat_basis(ex.get("basis_bps"))
        # PM depth imbalance — we only have mid/spread, not sizes, so fallback
        # to mid-spread asymmetry proxy: heavier up_mid vs down_mid difference.
        # When bid/ask available we use those directly in a size-less proxy.
        up_bid, up_ask = snap.get("up_bid"), snap.get("up_ask")
        down_bid, down_ask = snap.get("down_bid"), snap.get("down_ask")
        # Use spread tightness as pseudo-size: tighter book ⇒ heavier
        def _tight(bid, ask):
            if not bid or not ask or ask <= bid:
                return 0.0
            spread = ask - bid
            return max(0.0, 1.0 - min(spread / 0.05, 1.0))  # 5¢ spread ≈ zero weight
        f_pm_depth = feat_pm_depth_imbalance(
            up_bid_size=_tight(up_bid, up_ask),
            up_ask_size=_tight(up_bid, up_ask) * 0.5 if up_ask else 0.0,
            down_bid_size=_tight(down_bid, down_ask),
            down_ask_size=_tight(down_bid, down_ask) * 0.5 if down_ask else 0.0,
        )
        return {
            "btc_imbalance": f_bt_imb,
            "btc_cvd": f_cvd,
            "funding_rate": f_funding,
            "basis": f_basis,
            "pm_depth": f_pm_depth,
        }

    # ------------------------------------------------------------------- gates
    def _gates(
        self,
        p_our_side: float,
        ask_our_side: float,
        spread: float,
    ) -> Dict[str, bool]:
        cfg = self.config
        gates = {
            "p_min": p_our_side >= cfg.p_entry_min,
            "edge": (p_our_side - ask_our_side) >= cfg.entry_edge_min,
            "spread": (spread or 0.0) <= cfg.max_spread,
            "price_band": cfg.price_min <= ask_our_side <= cfg.price_max,
        }
        # Guard against trading when BTC is hugging the session open (coin-flip zone).
        if cfg.min_target_delta and cfg.min_target_delta > 0:
            btc_now = getattr(self.chainlink, "price", None)
            btc_open = self.state.session_btc_open
            if btc_now and btc_open:
                delta = abs(btc_now / btc_open - 1.0)
                gates["target_delta"] = delta >= cfg.min_target_delta
            else:
                # Can't evaluate → block entry to be safe
                gates["target_delta"] = False
        return gates

    # -------------------------------------------------------------- main tick
    async def _tick(self) -> None:
        self.config = ProphetConfig.load()  # hot-reload
        cfg = self.config
        if not cfg.enabled:
            return

        market = getattr(self.finder, "current_5m", None) if self.finder else None
        if not market:
            self.state.session_phase = "idle"
            return

        slug = market.get("slug")
        ts_start = market.get("ts_start")
        ts_end = market.get("ts_end")
        # btc_open lives on the session tracker (set when the collector rolls the session)
        btc_open = getattr(self.tracker, "btc_open", None) if self.tracker else None
        if not slug or not ts_start or not ts_end:
            return

        # Detect session rollover
        if self.state.session_slug != slug:
            # If previous session left an open position un-settled (bot was down
            # during frozen phase, or exit never fired), resolve it now using the
            # last known btc price vs old session open — otherwise it hangs as OPEN forever.
            if self.state.position_side and self.state.session_btc_open:
                try:
                    await self._settle_on_expiry()
                except Exception:
                    logger.exception("orphan settle on rollover")
            self.state.session_slug = slug
            self.state.session_ts_start = ts_start
            self.state.session_btc_open = btc_open
            self.state.trades_this_session = 0
            self._last_flip_ts = 0.0
        # btc_open may arrive a tick or two late — patch it in whenever known
        if btc_open and not self.state.session_btc_open:
            self.state.session_btc_open = btc_open
            if self._current_pred_handle:
                try:
                    self._current_pred_handle.close()
                except Exception:
                    pass
                self._current_pred_handle = None
                self._current_pred_file = None

        now = time.time()
        elapsed = max(0.0, now - ts_start)
        time_left = max(0.0, ts_end - now)
        phase = self._resolve_phase(elapsed)
        self.state.session_phase = phase

        # Price & vol
        btc_now = getattr(self.chainlink, "price", None)
        self.vol.update(btc_now or 0.0)
        sigma_ann = self.vol.sigma_annual()
        if sigma_ann is None:
            regime = "warmup"
        elif sigma_ann < cfg.min_sigma_ann:
            regime = "dead"
        elif sigma_ann > cfg.max_sigma_ann:
            regime = "storm"
        else:
            regime = "normal"
        self.state.vol_regime = regime
        self.state.sigma_annual = sigma_ann

        snap = self.clob.snapshot() if self.clob else {}
        features = self._collect_features(snap)

        # Prediction
        if btc_now and btc_open and sigma_ann:
            comp = blended_p_up(
                btc_now=btc_now,
                btc_open=btc_open,
                sigma_annual=sigma_ann,
                time_left_sec=time_left,
                session_len_sec=SESSION_LEN,
                features=features,
                weights=cfg.weights(),
                toggles=cfg.toggles(),
            )
        else:
            comp = None

        # --- EWMA smoothing of P(Up) to de-jitter gate evaluations ------------
        p_raw = comp.p_blended if comp else None
        if comp is not None:
            if cfg.p_ewma_enabled:
                # Reset smoother on new session.
                if self._p_smoothed is None or self._p_smoothed_slug != slug:
                    self._p_smoothed = comp.p_blended
                else:
                    lam = max(0.0, min(0.999, cfg.p_ewma_lambda))
                    self._p_smoothed = lam * self._p_smoothed + (1 - lam) * comp.p_blended
                self._p_smoothed_slug = slug
                # Override the blended value so every downstream consumer
                # (gates, exit check, trade log, display) sees the smoothed P.
                comp.p_blended = self._p_smoothed
            else:
                self._p_smoothed = comp.p_blended
                self._p_smoothed_slug = slug

        # Persist prediction
        if comp and slug:
            rec = {
                "ts": now,
                "elapsed": round(elapsed, 2),
                "time_left": round(time_left, 2),
                "phase": phase,
                "btc": btc_now,
                "btc_open": btc_open,
                "sigma_ann": sigma_ann,
                "p_base": comp.p_base,
                "p_raw": p_raw,             # un-smoothed blended P
                "p_up": comp.p_blended,      # smoothed P (what the bot actually acted on)
                "alpha": comp.alpha,
                "features": comp.features,
                "contributions": comp.contributions,
                "up_ask": snap.get("up_ask"),
                "down_ask": snap.get("down_ask"),
            }
            self._log_prediction(slug, rec)
            self.state.last_prediction = {
                "p_up": comp.p_blended,
                "p_base": comp.p_base,
                "alpha": comp.alpha,
                "contributions": comp.contributions,
                "features": comp.features,
                "up_ask": snap.get("up_ask"),
                "down_ask": snap.get("down_ask"),
                "time_left": round(time_left, 1),
                "phase": phase,
            }

        # Poll pending LIVE order first (if any)
        if self.state.pending_order_id:
            await self._poll_pending(now)

        # Trading logic
        if comp and phase in ("main", "revise") and not self.state.pending_order_id:
            await self._maybe_trade(comp, snap, phase, now)

        # Resolve session at end
        if phase == "frozen" and self.state.position_side and time_left <= 1.0:
            await self._settle_on_expiry()

        self.state.last_update_ts = now

    # --------------------------------------------------------------- trading
    async def _maybe_trade(self, comp, snap: Dict[str, Any], phase: str, now: float):
        cfg = self.config
        # Daily / session / loss limits disabled by request — no caps.

        p_up = comp.p_blended
        p_down = 1.0 - p_up
        up_ask = snap.get("up_ask")
        down_ask = snap.get("down_ask")
        spread_up = snap.get("spread_up") or 0.0
        spread_down = snap.get("spread_down") or 0.0

        # Exit logic first
        if self.state.position_side:
            await self._maybe_exit(comp, snap, phase, now)
            return

        # Entry logic (revise also open — no per-session cap)

        # Pick best side
        if up_ask and p_up > p_down:
            gates = self._gates(p_up, up_ask, spread_up)
            if all(gates.values()):
                await self._submit_entry("up", up_ask, p_up, now)
                return
        if down_ask and p_down > p_up:
            gates = self._gates(p_down, down_ask, spread_down)
            if all(gates.values()):
                await self._submit_entry("down", down_ask, p_down, now)
                return

    async def _maybe_exit(self, comp, snap, phase, now):
        cfg = self.config
        side = self.state.position_side
        if not side:
            return
        p_our = comp.p_blended if side == "up" else (1 - comp.p_blended)
        cur_bid = snap.get(f"{side}_bid")
        if not cur_bid or not self.state.position_avg_price:
            return
        pnl_pct = (cur_bid - self.state.position_avg_price) / self.state.position_avg_price

        held = now - (self.state.position_opened_at or now)
        mode = cfg.exit_mode

        should_exit = False
        reason = None

        if mode in ("tp_sl", "hybrid"):
            if pnl_pct >= cfg.tp_pct:
                should_exit, reason = True, f"TP {pnl_pct*100:.1f}%"
            elif pnl_pct <= -cfg.sl_pct:
                should_exit, reason = True, f"SL {pnl_pct*100:.1f}%"

        if not should_exit and mode in ("flip", "hybrid") and held >= cfg.min_hold_seconds:
            if p_our < cfg.flip_p_threshold:
                should_exit, reason = True, f"flip P={p_our:.2f}"

        if not should_exit and mode == "hybrid":
            if p_our < cfg.early_exit_p:
                should_exit, reason = True, f"early-exit P={p_our:.2f}"

        if should_exit:
            await self._submit_exit(reason, now)

    async def _submit_entry(self, side: str, ask_price: float, p_side: float, now: float):
        cfg = self.config
        # trade_size is SHARES (whole tokens). Integer avoids Polymarket precision
        # errors — maker/taker USDC amounts collapse to price's 3 decimals.
        qty = max(1, int(round(cfg.trade_size)))
        if cfg.paper_mode:
            self.state.position_side = side
            self.state.position_qty = qty
            self.state.position_avg_price = ask_price
            self.state.position_opened_at = now
            self.state.trades_today += 1
            self.state.trades_this_session += 1
            logger.info(f"[PAPER PROPHET] BUY {side.upper()} {qty:.1f} @ ${ask_price:.3f} (P={p_side:.2f})")
            self._log_trade({
                "ts": now,
                "kind": "entry",
                "side": side,
                "qty": qty,
                "price": ask_price,
                "cost": qty * ask_price,
                "p_side": p_side,
                "slug": self.state.session_slug,
                "mode": "paper",
            })
            self.state.save()
            return
        # LIVE path — submit real FOK taker BUY via order_executor
        market = getattr(self.finder, "current_5m", None) or {}
        token_id = market.get("up_token_id") if side == "up" else market.get("down_token_id")
        slug = self.state.session_slug
        if not token_id:
            self.state.last_error = "LIVE entry: no token_id for side"
            logger.error(self.state.last_error)
            return
        try:
            from bot.order_executor import submit_order
            result = await submit_order({
                "slug": slug,
                "side": "BUY",
                "price": round(ask_price, 3),
                "shares": int(qty),
                "order_type": "taker",
                "token_id": token_id,
            }, self.config)
            oid = result.get("order_id")
            if not oid:
                self.state.last_error = f"LIVE entry: no order_id in {str(result)[:200]}"
                logger.error(self.state.last_error)
                return
            self.state.pending_order_id = oid
            self.state.pending_intent = "entry"
            self.state.pending_side = side
            self.state.pending_price = round(ask_price, 3)
            self.state.pending_qty = int(qty)
            self.state.pending_token_id = token_id
            self.state.pending_submitted_at = now
            self.state.save()
            logger.info(f"[PROPHET LIVE] FOK BUY {side.upper()} {qty:.1f} @ ${ask_price:.3f} → {oid[:10]}…")
        except Exception as e:
            self.state.last_error = f"entry submit failed: {e}"
            logger.exception("[PROPHET LIVE] entry submit")

    async def _submit_exit(self, reason: str, now: float):
        cfg = self.config
        side = self.state.position_side
        qty = self.state.position_qty
        if not side or qty <= 0:
            return
        logger.info(f"[PROPHET] EXIT {side.upper()} {qty:.1f} reason={reason}")
        if cfg.paper_mode:
            # Simulate at current bid
            snap = self.clob.snapshot() if self.clob else {}
            exit_price = snap.get(f"{side}_bid") or self.state.position_avg_price
            entry_price = self.state.position_avg_price
            pnl = (exit_price - entry_price) * qty
            self.state.bank += pnl
            self.state.pnl_today += pnl
            self.state.pnl_total += pnl
            self._log_trade({
                "ts": now,
                "kind": "exit",
                "side": side,
                "qty": qty,
                "entry_price": entry_price,
                "exit_price": exit_price,
                "pnl": pnl,
                "pnl_pct": (exit_price - entry_price) / entry_price if entry_price else 0.0,
                "reason": reason,
                "slug": self.state.session_slug,
                "mode": "paper",
            })
            self.state.position_side = None
            self.state.position_qty = 0.0
            self.state.position_avg_price = 0.0
            self.state.position_opened_at = None
            self.state.save()
            return
        # LIVE exit — FOK SELL
        snap = self.clob.snapshot() if self.clob else {}
        bid = snap.get(f"{side}_bid")
        market = getattr(self.finder, "current_5m", None) or {}
        token_id = market.get("up_token_id") if side == "up" else market.get("down_token_id")
        if not token_id or not bid:
            self.state.last_error = "LIVE exit: no token_id or bid"
            logger.error(self.state.last_error)
            return
        try:
            from bot.order_executor import submit_order
            result = await submit_order({
                "slug": self.state.session_slug,
                "side": "SELL",
                "price": round(bid, 3),
                "shares": int(round(qty)),
                "order_type": "taker",
                "token_id": token_id,
            }, self.config)
            oid = result.get("order_id")
            if not oid:
                self.state.last_error = f"LIVE exit: no order_id in {str(result)[:200]}"
                logger.error(self.state.last_error)
                return
            self.state.pending_order_id = oid
            self.state.pending_intent = "exit"
            self.state.pending_side = side
            self.state.pending_price = round(bid, 3)
            self.state.pending_qty = round(qty, 2)
            self.state.pending_token_id = token_id
            self.state.pending_submitted_at = now
            self.state.save()
            logger.info(f"[PROPHET LIVE] FOK SELL {side.upper()} {qty:.1f} @ ${bid:.3f} → {oid[:10]}… ({reason})")
        except Exception as e:
            self.state.last_error = f"exit submit failed: {e}"
            logger.exception("[PROPHET LIVE] exit submit")

    def _clear_pending(self):
        self.state.pending_order_id = None
        self.state.pending_intent = None
        self.state.pending_side = None
        self.state.pending_price = None
        self.state.pending_qty = None
        self.state.pending_token_id = None
        self.state.pending_submitted_at = None

    async def _poll_pending(self, now: float):
        oid = self.state.pending_order_id
        if not oid:
            return
        if self.config.paper_mode:
            self._clear_pending()
            return
        try:
            from bot.order_executor import get_order_status, cancel_order
            info = await get_order_status(oid, self.config)
        except Exception as e:
            logger.warning(f"[PROPHET LIVE] pending status failed: {e}")
            return

        filled = bool(info.get("filled"))
        status_str = (info.get("order_status") or "").upper()
        size_matched = float(info.get("size_matched") or 0)
        terminal = status_str in {"FILLED", "CANCELED", "CANCELLED", "EXPIRED", "KILLED"}

        intent = self.state.pending_intent
        side = self.state.pending_side
        avg_price = self.state.pending_price or 0.0

        if filled or (terminal and size_matched > 0):
            size = size_matched or (self.state.pending_qty or 0.0)
            if intent == "entry":
                self.state.position_side = side
                self.state.position_qty = size
                self.state.position_avg_price = avg_price
                self.state.position_opened_at = now
                self.state.trades_today += 1
                self.state.trades_this_session += 1
                self._log_trade({
                    "ts": now, "kind": "entry", "side": side,
                    "qty": size, "price": avg_price,
                    "cost": size * avg_price,
                    "slug": self.state.session_slug, "mode": "live",
                    "order_id": oid,
                })
                logger.info(f"[PROPHET LIVE] ENTRY FILLED {side.upper()} {size:.2f} @ ${avg_price:.3f}")
            elif intent == "exit":
                entry_price = self.state.position_avg_price
                exit_price = avg_price
                pnl = (exit_price - entry_price) * size
                self.state.bank += pnl
                self.state.pnl_today += pnl
                self.state.pnl_total += pnl
                self._log_trade({
                    "ts": now, "kind": "exit", "side": side,
                    "qty": size,
                    "entry_price": entry_price,
                    "exit_price": exit_price,
                    "pnl": pnl,
                    "pnl_pct": (exit_price - entry_price) / entry_price if entry_price else 0.0,
                    "slug": self.state.session_slug, "mode": "live",
                    "order_id": oid,
                })
                logger.info(f"[PROPHET LIVE] EXIT FILLED {side.upper()} {size:.2f} @ ${avg_price:.3f} pnl={pnl:+.2f}")
                self.state.position_side = None
                self.state.position_qty = 0.0
                self.state.position_avg_price = 0.0
                self.state.position_opened_at = None
            self._clear_pending()
            self.state.save()
            return

        if terminal:
            logger.info(f"[PROPHET LIVE] FOK {intent} not filled ({status_str})")
            self._clear_pending()
            self.state.save()
            return

        # Non-terminal + timeout
        age = now - (self.state.pending_submitted_at or now)
        if age > self.config.pending_timeout:
            try:
                await cancel_order(oid, self.config)
            except Exception as e:
                logger.warning(f"[PROPHET LIVE] cancel failed: {e}")
            logger.info(f"[PROPHET LIVE] Pending {oid[:10]}… timed out — cancelled")
            self._clear_pending()
            self.state.save()

    async def _settle_on_expiry(self):
        """On 'frozen' end-of-session: book paper outcome or wait for on-chain."""
        side = self.state.position_side
        qty = self.state.position_qty
        btc_now = getattr(self.chainlink, "price", None)
        btc_open = self.state.session_btc_open
        if not side or not btc_now or not btc_open:
            return
        won_up = btc_now > btc_open
        is_win = (side == "up" and won_up) or (side == "down" and not won_up)
        entry_price = self.state.position_avg_price
        payout_price = 1.0 if is_win else 0.0
        payout = qty * payout_price
        pnl = payout - qty * entry_price
        self.state.bank += pnl
        self.state.pnl_today += pnl
        self.state.pnl_total += pnl
        mode = "paper" if self.config.paper_mode else "live"
        logger.info(f"[PROPHET] resolve {side} ({mode}): {'WIN' if is_win else 'LOSS'} pnl={pnl:+.2f}")
        self._log_trade({
            "ts": time.time(),
            "kind": "settle",
            "side": side,
            "qty": qty,
            "entry_price": entry_price,
            "exit_price": payout_price,
            "pnl": pnl,
            "pnl_pct": (payout_price - entry_price) / entry_price if entry_price else 0.0,
            "reason": "WIN" if is_win else "LOSS",
            "slug": self.state.session_slug,
            "mode": mode,
        })
        self.state.position_side = None
        self.state.position_qty = 0.0
        self.state.position_avg_price = 0.0
        self.state.position_opened_at = None
        self.state.save()

    # ----------------------------------------------------------------- runner
    async def run(self):
        self._running = True
        self.state.running = True
        self.state.paper_mode = self.config.paper_mode
        self.state.save()
        logger.info("Prophet BTC M5 bot started")
        while self._running:
            try:
                await self._tick()
            except Exception as e:
                self.state.last_error = f"tick error: {e}"
                logger.exception("prophet tick")
            self.state.save()
            await asyncio.sleep(1.0)

    def stop(self):
        self._running = False
        self.state.running = False
        try:
            if self._current_pred_handle:
                self._current_pred_handle.close()
        except Exception:
            pass
        self.state.save()
