"""Log dry-run trades to JSON files for dashboard display."""

import json
import os
import time

DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "trades")


class TradeLogger:
    def __init__(self):
        os.makedirs(DATA_DIR, exist_ok=True)
        self._log_file = os.path.join(DATA_DIR, "dryrun_trades.json")
        self._trades = self._load()

    def _load(self):
        if os.path.exists(self._log_file):
            with open(self._log_file) as f:
                return json.load(f)
        return []

    def log_trade(self, trade):
        trade["logged_at"] = time.time()
        self._trades.append(trade)
        self._save()

    def _save(self):
        with open(self._log_file, "w") as f:
            json.dump(self._trades, f, indent=2)

    def get_trades(self, limit=100):
        return self._trades[-limit:]

    def get_stats(self):
        if not self._trades:
            return {"total": 0}
        wins = sum(1 for t in self._trades if t.get("win"))
        pnls = [t.get("pnl", 0) for t in self._trades]
        return {
            "total": len(self._trades),
            "wins": wins,
            "win_rate": round(wins / len(self._trades) * 100, 1),
            "total_pnl": round(sum(pnls), 2),
        }
