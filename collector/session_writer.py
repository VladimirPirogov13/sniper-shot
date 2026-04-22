"""Write session ticks to JSON files."""

import json
import os
import time
import logging

logger = logging.getLogger(__name__)

DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "sessions")


class SessionWriter:
    def __init__(self):
        self.current_session = None
        self._filename = None
        os.makedirs(DATA_DIR, exist_ok=True)

    def start_session(self, market_info, btc_open):
        slug = market_info["slug"]
        self.current_session = {
            "slug": slug,
            "market_type": market_info["market_type"],
            "ts_start": market_info["ts_start"],
            "ts_end": market_info["ts_end"],
            "btc_open": btc_open,
            "btc_close": None,
            "outcome": None,
            "up_token_id": market_info["up_token_id"],
            "down_token_id": market_info["down_token_id"],
            "ticks": [],
        }
        self._filename = os.path.join(DATA_DIR, f"{slug}.json")
        logger.info(f"Session started: {slug}")

    def add_tick(self, btc_price, clob_snapshot, btc_open):
        if not self.current_session:
            return
        t = len(self.current_session["ticks"])
        ts = self.current_session["ts_start"] + t
        delta_pct = ((btc_price - btc_open) / btc_open * 100) if btc_open else 0.0

        tick = {
            "t": t,
            "ts": ts,
            "btc": round(btc_price, 2),
            "up_mid": clob_snapshot.get("up_mid"),
            "down_mid": clob_snapshot.get("down_mid"),
            "up_bid": clob_snapshot.get("up_bid"),
            "up_ask": clob_snapshot.get("up_ask"),
            "down_bid": clob_snapshot.get("down_bid"),
            "down_ask": clob_snapshot.get("down_ask"),
            "spread_up": clob_snapshot.get("spread_up"),
            "spread_down": clob_snapshot.get("spread_down"),
            "btc_delta_pct": round(delta_pct, 6),
        }
        self.current_session["ticks"].append(tick)

    def end_session(self, btc_close):
        if not self.current_session:
            return
        self.current_session["btc_close"] = btc_close
        btc_open = self.current_session["btc_open"]
        if btc_close and btc_open:
            self.current_session["outcome"] = "Up" if btc_close >= btc_open else "Down"
        self._save()
        logger.info(f"Session ended: {self.current_session['slug']} -> {self.current_session['outcome']}")
        self.current_session = None

    def _save(self):
        if self._filename and self.current_session:
            with open(self._filename, "w") as f:
                json.dump(self.current_session, f, indent=2)

    def save_partial(self):
        """Save current state (for crash recovery)."""
        self._save()
