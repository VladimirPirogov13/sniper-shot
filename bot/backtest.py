"""Backtest sniper strategy over historical sessions."""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from bot.sniper_bot import SniperBot
from analyzer.reversal_stats import load_sessions


def run_backtest(sessions, config):
    """Run backtest with given config, return list of trades and stats."""
    bot = SniperBot(config)
    trades = []

    for s in sessions:
        duration = s["ts_end"] - s["ts_start"]
        for t in range(len(s["ticks"])):
            trade = bot.evaluate(s, t)
            if trade:
                trade["slug"] = s["slug"]
                trade["outcome"] = s["outcome"]
                trade["pnl"] = SniperBot.calculate_pnl(trade, s["outcome"])
                trade["win"] = trade["side"] == s["outcome"]
                trades.append(trade)
                break  # One trade per session

    return trades, compute_stats(trades)


def simulate_maker_fill(session, entry_tick, limit_price, side):
    """Check if a limit order would have been filled."""
    for tick in session["ticks"][entry_tick:]:
        if side == "Up" and tick.get("up_ask") and tick["up_ask"] <= limit_price:
            return True, tick["t"]
        if side == "Down" and tick.get("down_ask") and tick["down_ask"] <= limit_price:
            return True, tick["t"]
    return False, None


def compute_stats(trades):
    """Compute summary statistics from trade list."""
    if not trades:
        return {"total": 0}

    wins = [t for t in trades if t["win"]]
    losses = [t for t in trades if not t["win"]]
    pnls = [t["pnl"] for t in trades]
    cumulative = []
    running = 0
    max_dd = 0
    peak = 0

    for p in pnls:
        running += p
        cumulative.append(running)
        if running > peak:
            peak = running
        dd = peak - running
        if dd > max_dd:
            max_dd = dd

    avg_win = sum(t["pnl"] for t in wins) / len(wins) if wins else 0
    avg_loss = sum(t["pnl"] for t in losses) / len(losses) if losses else 0
    gross_profit = sum(t["pnl"] for t in wins)
    gross_loss = abs(sum(t["pnl"] for t in losses))

    return {
        "total": len(trades),
        "wins": len(wins),
        "losses": len(losses),
        "win_rate": round(len(wins) / len(trades) * 100, 1),
        "total_pnl": round(sum(pnls), 2),
        "avg_win": round(avg_win, 4),
        "avg_loss": round(avg_loss, 4),
        "profit_factor": round(gross_profit / gross_loss, 2) if gross_loss > 0 else float("inf"),
        "max_drawdown": round(max_dd, 2),
        "equity_curve": cumulative,
    }


if __name__ == "__main__":
    data_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "sessions")
    sessions = load_sessions(data_dir)
    print(f"Loaded {len(sessions)} sessions")

    config = {"t_offset": 15, "min_delta": 0.01, "trade_size": 5, "order_type": "taker"}
    trades, stats = run_backtest(sessions, config)
    print(f"\nBacktest results (T-{config['t_offset']}s, delta>{config['min_delta']}%):")
    for k, v in stats.items():
        if k != "equity_curve":
            print(f"  {k}: {v}")
