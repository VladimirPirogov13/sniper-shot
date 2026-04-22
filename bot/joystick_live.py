"""Joystick — Real-time Binary Option Pricer для Polymarket BTC Up/Down.

Основан на Geometric Brownian Motion модели:
  d₂ = ln(S_t / K) / (σ · √τ)
  P(S_T > K) = N(d₂)

Где:
  S_t — текущая цена BTC
  K   — цена на открытии окна (target)
  σ   — per-second realized volatility (EWMA, λ=0.94)
  τ   — секунд до конца окна
  N() — CDF стандартного нормального распределения

Ставка делается когда P_model ≥ threshold И маржа ≥ min_margin.

Полная спецификация в JOYSTICK_ALGORITHM.md
"""

import asyncio
import json
import logging
import math
import os
import time
from dataclasses import dataclass, asdict, field
from typing import Optional

logger = logging.getLogger("joystick_live")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_FILE = os.path.join(BASE_DIR, "data", "joystick_live_state.json")
CONFIG_FILE = os.path.join(BASE_DIR, "data", "joystick_live_config.json")
TRADES_FILE = os.path.join(BASE_DIR, "data", "joystick_live_trades.json")


# ============================================================
# Fast normal CDF (Abramowitz & Stegun, max error < 7.5e-8)
# ============================================================
def norm_cdf(x: float) -> float:
    """Approximation of N(x) without scipy."""
    if x < -8:
        return 0.0
    if x > 8:
        return 1.0
    sign = 1 if x >= 0 else -1
    x = abs(x)
    t = 1.0 / (1.0 + 0.2316419 * x)
    t2 = t * t
    t3 = t2 * t
    t4 = t3 * t
    t5 = t4 * t
    d = 0.3989422804014327  # 1/sqrt(2π)
    p = d * math.exp(-0.5 * x * x) * (
        0.319381530 * t
        - 0.356563782 * t2
        + 1.781477937 * t3
        - 1.821255978 * t4
        + 1.330274429 * t5
    )
    return 0.5 + sign * (0.5 - p)


# ============================================================
# EWMA Volatility (per-second, λ=0.94 RiskMetrics standard)
# ============================================================
class EWMAVolatility:
    def __init__(self, lambda_: float = 0.94, min_samples: int = 60):
        self.lambda_ = lambda_
        self.variance: Optional[float] = None
        self.last_price: Optional[float] = None
        self.last_update: float = 0.0
        self.n_samples: int = 0
        self.min_samples = min_samples

    def update(self, price: float):
        """Update with new price observation (should be called ~1/sec)."""
        now = time.time()
        if self.last_price is None or price <= 0:
            self.last_price = price
            self.last_update = now
            return

        # Log return
        try:
            r = math.log(price / self.last_price)
        except (ValueError, ZeroDivisionError):
            return

        self.last_price = price
        self.last_update = now
        self.n_samples += 1

        if self.variance is None:
            self.variance = r * r
        else:
            self.variance = self.lambda_ * self.variance + (1 - self.lambda_) * r * r

    def get_sigma(self) -> Optional[float]:
        """Per-second volatility, None if not enough samples."""
        if self.variance is None or self.n_samples < self.min_samples:
            return None
        return math.sqrt(self.variance)

    def get_sigma_annualized(self) -> Optional[float]:
        s = self.get_sigma()
        if s is None:
            return None
        return s * math.sqrt(365.25 * 24 * 3600)

    def reset_partial(self):
        """Keep variance estimate but reset sample count (on reconnect)."""
        self.n_samples = max(self.n_samples, self.min_samples)


# ============================================================
# Configuration & State
# ============================================================
@dataclass
class JoystickLiveConfig:
    enabled: bool = False
    paper_mode: bool = True

    # Core algorithm params
    p_threshold: float = 0.90        # min P_model to enter
    min_margin: float = 0.03         # min (1 - cost) / cost
    sniper_window: int = 30          # seconds before end to monitor
    ewma_lambda: float = 0.94        # RiskMetrics standard
    obi_weight: float = 0.0          # disabled by default (no OBI feed yet)

    # Position sizing
    trade_size: int = 5              # fixed shares (when sizing=fixed)
    trade_size_mode: str = "fixed"   # fixed | half_kelly | quarter_kelly
    capital: float = 100.0

    # Order
    order_type: str = "maker"        # maker | taker
    market_type: str = "5m"          # 5m | 15m

    # Safety
    max_loss_per_day: float = 20.0
    max_trades_per_day: int = 5000
    min_delta_mode: str = "usd"      # "usd" | "pct"
    min_delta_usd: float = 5.0       # used if mode=usd
    min_delta_pct: float = 0.01      # used if mode=pct (e.g. 0.01 = 0.01%)

    # VPN
    use_vpn_for_orders: bool = True
    vpn_proxy: str = "socks5h://127.0.0.1:1080"

    @classmethod
    def load(cls) -> "JoystickConfig":
        os.makedirs(os.path.dirname(CONFIG_FILE), exist_ok=True)
        if os.path.exists(CONFIG_FILE):
            try:
                with open(CONFIG_FILE) as f:
                    data = json.load(f)
                return cls(**{k: v for k, v in data.items() if k in cls.__dataclass_fields__})
            except Exception as e:
                logger.error(f"Failed to load joystick config: {e}")
        return cls()

    def save(self):
        os.makedirs(os.path.dirname(CONFIG_FILE), exist_ok=True)
        with open(CONFIG_FILE, "w") as f:
            json.dump(asdict(self), f, indent=2)


@dataclass
class JoystickLiveState:
    running: bool = False
    enabled: bool = False
    paper_mode: bool = True
    last_heartbeat: float = 0.0

    # Current session
    current_slug: Optional[str] = None
    current_btc: Optional[float] = None
    current_btc_open: Optional[float] = None
    current_delta_pct: Optional[float] = None
    current_up_mid: Optional[float] = None
    current_down_mid: Optional[float] = None
    time_left: int = 0

    # Model outputs
    sigma: Optional[float] = None
    sigma_annualized: Optional[float] = None
    d2: Optional[float] = None
    p_model: Optional[float] = None
    p_market: Optional[float] = None
    edge: Optional[float] = None
    ewma_samples: int = 0

    # Decision
    last_action: str = "idle"
    last_action_time: float = 0.0
    in_sniper_window: bool = False
    has_bet_current: bool = False
    pending_trade: Optional[dict] = None

    # Stats
    bank: float = 100.0
    trades_today: int = 0
    pnl_today: float = 0.0
    total_trades: int = 0
    total_pnl: float = 0.0
    wins: int = 0
    losses: int = 0
    skipped: int = 0  # sessions where bot was enabled but no trade taken
    skipped_today: int = 0
    errors: list = field(default_factory=list)

    def save(self):
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        with open(STATE_FILE, "w") as f:
            json.dump(asdict(self), f, indent=2, default=str)


# ============================================================
# Joystick Bot
# ============================================================
class JoystickLiveBot:
    def __init__(self, chainlink, poller_5m, poller_15m, finder):
        self.chainlink = chainlink
        self.poller_5m = poller_5m
        self.poller_15m = poller_15m
        self.finder = finder

        self.config = JoystickLiveConfig.load()
        self.state = JoystickLiveState()
        self.state.bank = self.config.capital

        self.ewma = EWMAVolatility(lambda_=self.config.ewma_lambda)
        self._running = False
        self._tracked_slug: Optional[str] = None
        self._tracked_slug_enabled: bool = False  # was bot enabled when we tracked
        self._traded_slugs: set = set()
        self._reconcile_from_trades()

    def _reconcile_from_trades(self):
        """Rebuild state from persisted trades file (recover after restart)."""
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
            self._traded_slugs.add(t.get("slug"))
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
        logger.info(f"[JOYSTICK_LIVE] Reconciled from {total_trades} trades: bank=${bank:.2f} pnl=${total_pnl:+.2f} W/L={wins}/{losses}")

    def reload_config(self):
        new_cfg = JoystickLiveConfig.load()
        if new_cfg.ewma_lambda != self.config.ewma_lambda:
            # Re-create EWMA with new lambda
            self.ewma = EWMAVolatility(lambda_=new_cfg.ewma_lambda)
        self.config = new_cfg
        self.state.enabled = new_cfg.enabled
        self.state.paper_mode = new_cfg.paper_mode

    def _log(self, msg: str):
        self.state.last_action = msg
        self.state.last_action_time = time.time()
        logger.info(f"[JOYSTICK_LIVE] {msg}")

    def _add_error(self, err: str):
        self.state.errors.append({"ts": time.time(), "msg": str(err)[:200]})
        if len(self.state.errors) > 20:
            self.state.errors = self.state.errors[-20:]

    async def run(self):
        self._running = True
        self.state.running = True
        self._log("Joystick started")

        while self._running:
            try:
                await self._tick()
            except Exception as e:
                logger.error(f"Joystick tick error: {e}")
                self._add_error(e)

            self.state.last_heartbeat = time.time()
            self.state.save()
            await asyncio.sleep(1)

    def _compute_probability(self, btc_price: float, btc_open: float, tau: int, obi: float = 0.0):
        """Core: compute P(Up) using GBM + optional OBI correction.
        Returns (p_up, d2, sigma) or (None, None, None) if not enough data.
        """
        sigma = self.ewma.get_sigma()
        if sigma is None or sigma <= 0 or tau <= 0:
            return None, None, sigma

        if btc_price == btc_open:
            return 0.5, 0.0, sigma

        try:
            d2 = math.log(btc_price / btc_open) / (sigma * math.sqrt(tau))
        except (ValueError, ZeroDivisionError):
            return None, None, sigma

        p_up = norm_cdf(d2)

        # OBI correction via logit space
        if obi != 0 and self.config.obi_weight > 0:
            try:
                p_clipped = max(min(p_up, 1 - 1e-10), 1e-10)
                logit = math.log(p_clipped / (1 - p_clipped))
                logit += obi * self.config.obi_weight
                p_up = 1 / (1 + math.exp(-logit))
            except (ValueError, OverflowError):
                pass

        return p_up, d2, sigma

    async def _tick(self):
        self.reload_config()

        # Pick market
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
        now_ts = int(time.time())

        # Track session: detect window start, record btc_open
        if slug != self._tracked_slug:
            # Previous session ended — check if we skipped it
            if self._tracked_slug and self._tracked_slug_enabled and self._tracked_slug not in self._traded_slugs:
                self.state.skipped += 1
                self.state.skipped_today += 1
                self._log(f"Session skipped: {self._tracked_slug} (no signal)")

            self._tracked_slug = slug
            self._tracked_slug_enabled = self.config.enabled
            self.state.current_slug = slug
            self.state.current_btc_open = self.chainlink.price
            self.state.has_bet_current = False
            self.ewma.reset_partial()
            self._log(f"New {self.config.market_type} window: {slug}")

        # Backfill open price if missed at start — read from session file (ground truth)
        if self.state.current_btc_open is None:
            try:
                session_file = os.path.join(BASE_DIR, "data", "sessions", f"{slug}.json")
                if os.path.exists(session_file):
                    with open(session_file) as f:
                        sess = json.load(f)
                    bo = sess.get("btc_open")
                    if bo:
                        self.state.current_btc_open = bo
                        self._log(f"Recovered BTC open from session file: ${bo:.2f}")
            except Exception:
                pass
            # Last resort: use current price (not accurate but better than None)
            if self.state.current_btc_open is None and self.chainlink.price:
                self.state.current_btc_open = self.chainlink.price

        # Update EWMA with every tick
        if self.chainlink.price:
            self.ewma.update(self.chainlink.price)

        # Current state
        self.state.current_btc = self.chainlink.price
        btc_open = self.state.current_btc_open
        if self.state.current_btc and btc_open:
            self.state.current_delta_pct = (self.state.current_btc - btc_open) / btc_open * 100

        snap = poller.snapshot() if poller else {}
        self.state.current_up_mid = snap.get("up_mid")
        self.state.current_down_mid = snap.get("down_mid")
        self.state.time_left = max(0, market["ts_end"] - now_ts)

        sigma = self.ewma.get_sigma()
        self.state.sigma = sigma
        self.state.sigma_annualized = self.ewma.get_sigma_annualized()
        self.state.ewma_samples = self.ewma.n_samples

        # Compute P_model for display (even if not trading)
        if (
            self.state.current_btc
            and btc_open
            and self.state.time_left > 0
            and sigma
        ):
            p_up, d2, _ = self._compute_probability(self.state.current_btc, btc_open, self.state.time_left)
            if p_up is not None:
                # Display the "winning side" probability
                if p_up >= 0.5:
                    self.state.p_model = p_up
                    self.state.p_market = self.state.current_up_mid
                else:
                    self.state.p_model = 1 - p_up
                    self.state.p_market = self.state.current_down_mid
                self.state.d2 = d2
                if self.state.p_market:
                    self.state.edge = self.state.p_model - self.state.p_market

        # Are we in sniper window?
        tau = self.state.time_left
        self.state.in_sniper_window = 0 < tau <= self.config.sniper_window

        if not self.config.enabled:
            return

        # Mark current session as "candidate" (bot is enabled) so skipped counter will trigger
        self._tracked_slug_enabled = True

        if not self.state.in_sniper_window:
            return

        # Already bet on this slug
        if slug in self._traded_slugs:
            return

        # Safety limits
        if self.state.pnl_today <= -self.config.max_loss_per_day:
            return
        if self.state.trades_today >= self.config.max_trades_per_day:
            return

        # Need fresh data
        if not self.state.current_btc or not btc_open:
            return
        if sigma is None:
            return

        # Min delta filter — either USD or percent based on mode
        abs_delta_usd = abs(self.state.current_btc - btc_open)
        abs_delta_pct = abs((self.state.current_btc - btc_open) / btc_open * 100) if btc_open else 0
        if self.config.min_delta_mode == "pct":
            if abs_delta_pct < self.config.min_delta_pct:
                return
        else:
            if abs_delta_usd < self.config.min_delta_usd:
                return

        # Compute probability
        p_up, d2, _ = self._compute_probability(self.state.current_btc, btc_open, tau)
        if p_up is None:
            return

        # Decide side
        up_mid = self.state.current_up_mid
        down_mid = self.state.current_down_mid
        if p_up >= self.config.p_threshold and up_mid:
            side = "Up"
            P = p_up
            token_price = up_mid
            token_id = market["up_token_id"]
        elif (1 - p_up) >= self.config.p_threshold and down_mid:
            side = "Down"
            P = 1 - p_up
            token_price = down_mid
            token_id = market["down_token_id"]
        else:
            return

        if not token_price or token_price <= 0 or token_price >= 1:
            return

        # Margin check with fees
        if self.config.order_type == "taker":
            fee = 0.072 * token_price * (1 - token_price)
        else:
            fee = 0.0
        cost = token_price + fee
        if cost >= 1:
            return
        margin = (1.0 - cost) / cost
        if margin < self.config.min_margin:
            return

        # Kelly sizing
        b = (1.0 - cost) / cost
        kelly_f = (P * b - (1 - P)) / b if b > 0 else 0
        kelly_f = max(0, min(kelly_f, 0.5))

        if self.config.trade_size_mode == "fixed":
            shares = self.config.trade_size
        else:
            mult = 0.5 if self.config.trade_size_mode == "half_kelly" else 0.25
            dollars = self.state.bank * kelly_f * mult
            shares = max(1, int(dollars / token_price))

        # Build trade record
        trade = {
            "slug": slug,
            "side": side,
            "price": round(token_price, 4),
            "shares": shares,
            "p_model": round(P, 4),
            "p_market": round(token_price, 4),
            "edge": round(P - token_price, 4),
            "margin": round(margin, 4),
            "fee": round(fee, 4),
            "kelly": round(kelly_f * 100, 1),
            "sigma": round(sigma, 8),
            "d2": round(d2, 3),
            "tau": tau,
            "btc_delta_pct": round(self.state.current_delta_pct or 0, 4),
            "order_type": self.config.order_type,
            "paper": self.config.paper_mode,
            "token_id": token_id,
            "entered_at": time.time(),
            "ts_end": market["ts_end"],
            "status": "submitted",
        }

        self._traded_slugs.add(slug)
        self.state.has_bet_current = True

        if self.config.paper_mode:
            self._log(
                f"PAPER {self.config.order_type} {side} @ ${token_price:.3f} x{shares} "
                f"(P={P:.3f}, d₂={d2:.2f}, τ={tau}s, margin={margin*100:.1f}%)"
            )
            trade["status"] = "filled_paper"
        else:
            try:
                from bot.order_executor import submit_order
                result = await submit_order(trade, self.config)
                trade.update(result)
                self._log(
                    f"LIVE {self.config.order_type} {side} @ ${token_price:.3f} x{shares}"
                )
            except Exception as e:
                trade["status"] = "error"
                trade["error"] = str(e)
                self._add_error(f"Live order failed: {e}")
                self._traded_slugs.discard(slug)
                self.state.has_bet_current = False
                return

        self.state.pending_trade = trade
        self._save_trade(trade)
        asyncio.create_task(self._settle_trade(trade, market["ts_end"]))

    async def _settle_trade(self, trade: dict, ts_end: int):
        wait_sec = max(0, ts_end - int(time.time())) + 5
        await asyncio.sleep(wait_sec)

        outcome = None
        for _ in range(5):
            try:
                slug = trade["slug"]
                session_file = os.path.join(BASE_DIR, "data", "sessions", f"{slug}.json")
                if os.path.exists(session_file):
                    with open(session_file) as f:
                        s = json.load(f)
                    outcome = s.get("outcome")
                    if outcome:
                        break
            except Exception:
                pass
            await asyncio.sleep(2)

        if not outcome:
            trade["status"] = "no_outcome"
            self._save_trade(trade)
            return

        won = outcome == trade["side"]
        price = trade["price"]
        shares = trade["shares"]
        fee = 0 if trade["order_type"] == "maker" else 0.072 * price * (1 - price)
        if won:
            pnl = shares * (1.0 - price - fee)
        else:
            pnl = -shares * (price + fee)

        trade["outcome"] = outcome
        trade["won"] = won
        trade["pnl"] = round(pnl, 4)
        trade["status"] = "settled"

        self.state.bank += pnl
        self.state.total_trades += 1
        self.state.trades_today += 1
        self.state.total_pnl += pnl
        self.state.pnl_today += pnl
        if won:
            self.state.wins += 1
        else:
            self.state.losses += 1
        self.state.pending_trade = None

        self._save_trade(trade)
        self.state.save()
        self._log(f"SETTLED {outcome} → P&L ${pnl:+.4f}, bank=${self.state.bank:.2f}")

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
            if t.get("slug") == trade["slug"] and t.get("entered_at") == trade["entered_at"]:
                trades[i] = trade
                found = True
                break
        if not found:
            trades.append(trade)
        trades = trades[-500:]
        with open(TRADES_FILE, "w") as f:
            json.dump(trades, f, indent=2)

    def stop(self):
        self._running = False
        self.state.running = False
