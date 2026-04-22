"""Live trading bot for Polymarket 5M BTC Up/Down markets.

Architecture:
- Single background loop that monitors current 5M session
- At T-offset seconds before end: evaluate entry conditions
- If conditions met: submit order (paper or live)
- State persisted in bot_state.json
- Configurable via /api/bot/config endpoint
"""

import asyncio
import json
import logging
import os
import time
from dataclasses import dataclass, asdict, field
from typing import Optional

logger = logging.getLogger("bot")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATE_FILE = os.path.join(BASE_DIR, "data", "bot_state.json")
CONFIG_FILE = os.path.join(BASE_DIR, "data", "bot_config.json")
TRADES_FILE = os.path.join(BASE_DIR, "data", "bot_trades.json")


@dataclass
class BotConfig:
    # Core state
    enabled: bool = False
    paper_mode: bool = True  # always start in paper

    # Strategy parameters (fixed by user)
    t_offset: int = 15  # seconds before end to enter
    max_entry_price: float = 0.95  # don't buy if price > this
    min_margin_pct: float = 5.0  # minimum margin (1 - price) * 100
    min_btc_delta_pct: float = 0.0  # 0 = no filter
    order_type: str = "maker"  # maker or taker

    # Position sizing
    trade_size_mode: str = "fixed"  # fixed | half_kelly | quarter_kelly
    fixed_shares: int = 5
    capital: float = 100.0

    # Safety
    max_loss_per_day: float = 20.0  # stop trading if daily loss exceeds this
    max_trades_per_day: int = 50
    market_type: str = "5m"  # 5m or 15m

    # VPN routing
    use_vpn_for_orders: bool = True
    vpn_proxy: str = "socks5h://127.0.0.1:1080"

    @classmethod
    def load(cls) -> "BotConfig":
        os.makedirs(os.path.dirname(CONFIG_FILE), exist_ok=True)
        if os.path.exists(CONFIG_FILE):
            try:
                with open(CONFIG_FILE) as f:
                    data = json.load(f)
                return cls(**{k: v for k, v in data.items() if k in cls.__dataclass_fields__})
            except Exception as e:
                logger.error(f"Failed to load config: {e}")
        return cls()

    def save(self):
        os.makedirs(os.path.dirname(CONFIG_FILE), exist_ok=True)
        with open(CONFIG_FILE, "w") as f:
            json.dump(asdict(self), f, indent=2)


@dataclass
class BotState:
    running: bool = False
    enabled: bool = False
    paper_mode: bool = True
    last_heartbeat: float = 0.0
    current_slug: Optional[str] = None
    current_btc_open: Optional[float] = None
    current_btc: Optional[float] = None
    current_delta: Optional[float] = None
    current_up_mid: Optional[float] = None
    current_down_mid: Optional[float] = None
    time_left: int = 0
    last_action: str = "idle"
    last_action_time: float = 0.0
    pending_trade: Optional[dict] = None
    bank: float = 100.0
    trades_today: int = 0
    pnl_today: float = 0.0
    total_trades: int = 0
    total_pnl: float = 0.0
    wins: int = 0
    losses: int = 0
    skipped: int = 0
    skipped_today: int = 0
    errors: list = field(default_factory=list)

    def save(self):
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        with open(STATE_FILE, "w") as f:
            json.dump(asdict(self), f, indent=2, default=str)


class TradingBot:
    def __init__(self, chainlink, poller, finder):
        self.chainlink = chainlink
        self.poller = poller
        self.finder = finder
        self.config = BotConfig.load()
        self.state = BotState()
        self.state.bank = self.config.capital
        self._running = False
        self._active_trade = None
        self._entered_slugs = set()  # track sessions we've already traded
        # Reconcile state from trades history
        self._reconcile_from_trades()

    def _reconcile_from_trades(self):
        """Rebuild state (bank, PnL, wins/losses) from persisted trades file.
        Called on startup to recover from restart.
        """
        if not os.path.exists(TRADES_FILE):
            return
        try:
            with open(TRADES_FILE) as f:
                trades = json.load(f)
        except Exception:
            return

        import datetime
        today_start = time.time() - (time.time() % 86400)  # naive UTC day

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
            self._entered_slugs.add(t.get("slug"))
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
        logger.info(f"[BOT] Reconciled from {total_trades} trades: bank=${bank:.2f} pnl=${total_pnl:+.2f} W/L={wins}/{losses}")

    def reload_config(self):
        self.config = BotConfig.load()
        self.state.enabled = self.config.enabled
        self.state.paper_mode = self.config.paper_mode

    def _log_action(self, action: str):
        self.state.last_action = action
        self.state.last_action_time = time.time()
        logger.info(f"[BOT] {action}")

    def _add_error(self, err: str):
        self.state.errors.append({"ts": time.time(), "msg": str(err)[:200]})
        if len(self.state.errors) > 20:
            self.state.errors = self.state.errors[-20:]

    async def run(self):
        """Main bot loop — runs in parallel with collector."""
        self._running = True
        self.state.running = True
        self._log_action("Bot started")

        while self._running:
            try:
                await self._tick()
            except Exception as e:
                logger.error(f"Bot tick error: {e}")
                self._add_error(e)

            self.state.last_heartbeat = time.time()
            self.state.save()
            await asyncio.sleep(1)

    async def _tick(self):
        # Reload config each tick so UI changes take effect
        self.reload_config()

        # Pick market based on config
        market = self.finder.current_5m if self.config.market_type == "5m" else self.finder.current_15m
        if not market:
            self.state.current_slug = None
            return

        self.state.current_slug = market["slug"]
        self.state.current_btc_open = self.state.current_btc_open or self.chainlink.price

        # Update live state
        now = int(time.time())
        self.state.current_btc = self.chainlink.price
        if self.state.current_btc and self.state.current_btc_open:
            self.state.current_delta = ((self.state.current_btc - self.state.current_btc_open) / self.state.current_btc_open) * 100

        snap = self.poller.snapshot()
        self.state.current_up_mid = snap.get("up_mid")
        self.state.current_down_mid = snap.get("down_mid")
        self.state.time_left = max(0, market["ts_end"] - now)

        # New session — reset open price and count skipped
        if self.state.current_slug != getattr(self, "_tracked_slug", None):
            prev_slug = getattr(self, "_tracked_slug", None)
            prev_enabled = getattr(self, "_tracked_slug_enabled", False)
            if prev_slug and prev_enabled and prev_slug not in self._entered_slugs:
                self.state.skipped += 1
                self.state.skipped_today += 1
                self._log_action(f"Session skipped: {prev_slug}")
            self._tracked_slug = self.state.current_slug
            self._tracked_slug_enabled = self.config.enabled
            self.state.current_btc_open = self.chainlink.price
            self._log_action(f"New {self.config.market_type} window: {market['slug']}")

        if not self.config.enabled:
            return

        # Mark current session as candidate
        self._tracked_slug_enabled = True

        # Daily safety limits
        if self.state.pnl_today <= -self.config.max_loss_per_day:
            self._log_action(f"STOP: daily loss limit reached (${self.state.pnl_today:.2f})")
            return
        if self.state.trades_today >= self.config.max_trades_per_day:
            return

        # Already traded this session?
        if market["slug"] in self._entered_slugs:
            return

        # Entry condition: time_left == t_offset (± 1 sec tolerance)
        if abs(self.state.time_left - self.config.t_offset) > 1:
            return

        # Evaluate entry
        btc_delta = self.state.current_delta or 0
        if abs(btc_delta) < self.config.min_btc_delta_pct:
            return

        side = "Up" if btc_delta > 0 else "Down"
        price = self.state.current_up_mid if side == "Up" else self.state.current_down_mid
        if not price or price <= 0 or price >= 1:
            return

        if price > self.config.max_entry_price:
            return  # too expensive

        margin = (1 - price) * 100
        if margin < self.config.min_margin_pct:
            return

        # All conditions met — execute
        shares = self._calc_size(price)
        if shares < 1:
            return

        token_id = market["up_token_id"] if side == "Up" else market["down_token_id"]

        trade = {
            "slug": market["slug"],
            "side": side,
            "price": round(price, 4),
            "shares": shares,
            "btc_delta": round(btc_delta, 4),
            "entered_at": time.time(),
            "ts_end": market["ts_end"],
            "order_type": self.config.order_type,
            "paper": self.config.paper_mode,
            "token_id": token_id,
            "status": "submitted",
        }

        self._entered_slugs.add(market["slug"])

        if self.config.paper_mode:
            self._log_action(f"PAPER {self.config.order_type} {side} @ ${price:.3f} x{shares} (Δ{btc_delta:+.3f}%)")
            trade["status"] = "filled"  # paper: assume instant fill
        else:
            # Live order
            try:
                from bot.order_executor import submit_order
                result = await submit_order(trade, self.config)
                trade.update(result)
                self._log_action(f"LIVE {self.config.order_type} {side} @ ${price:.3f} x{shares}")
            except Exception as e:
                trade["status"] = "error"
                trade["error"] = str(e)
                self._add_error(f"Live order failed: {e}")
                self._entered_slugs.discard(market["slug"])
                return

        self._active_trade = trade
        self.state.pending_trade = trade
        self._save_trade(trade)

        # Schedule settlement check at session end
        asyncio.create_task(self._settle_trade(trade, market["ts_end"]))

    def _calc_size(self, price: float) -> int:
        mode = self.config.trade_size_mode
        if mode == "fixed":
            return self.config.fixed_shares

        # Kelly-based sizing
        # Use historical stats if available (conservative defaults)
        wr = 0.85  # assumed win rate
        b = (1 - price) / price  # win/loss ratio
        kelly = max(0, min((wr * b - (1 - wr)) / b if b > 0 else 0, 0.25))

        mult = 1.0 if mode == "kelly" else 0.5 if mode == "half_kelly" else 0.25
        bet_fraction = kelly * mult
        dollars = self.state.bank * bet_fraction
        return max(1, int(dollars / price))

    async def _settle_trade(self, trade: dict, ts_end: int):
        # Wait until session ends + 5 sec grace
        wait_sec = max(0, ts_end - int(time.time())) + 5
        await asyncio.sleep(wait_sec)

        # Get outcome from session file
        outcome = None
        for attempt in range(5):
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

        # Calculate P&L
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

        # Update state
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
        self._active_trade = None

        self._save_trade(trade)
        self.state.save()
        self._log_action(f"SETTLED {outcome} → P&L ${pnl:+.4f}, bank=${self.state.bank:.2f}")

    def _save_trade(self, trade: dict):
        trades = []
        if os.path.exists(TRADES_FILE):
            try:
                with open(TRADES_FILE) as f:
                    trades = json.load(f)
            except Exception:
                pass
        # Update or append
        found = False
        for i, t in enumerate(trades):
            if t.get("slug") == trade["slug"] and t.get("entered_at") == trade["entered_at"]:
                trades[i] = trade
                found = True
                break
        if not found:
            trades.append(trade)

        # Keep last 500
        trades = trades[-500:]
        with open(TRADES_FILE, "w") as f:
            json.dump(trades, f, indent=2)

    def reset_daily(self):
        self.state.trades_today = 0
        self.state.pnl_today = 0.0
        self.state.errors = []

    def stop(self):
        self._running = False
        self.state.running = False
