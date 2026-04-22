"""Grid search over sniper bot parameters."""

import json
import os
import sys
from itertools import product

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from bot.backtest import run_backtest
from analyzer.reversal_stats import load_sessions

T_OFFSETS = [5, 10, 15, 20, 30, 45, 60, 90, 120]
MIN_DELTAS = [0.0, 0.01, 0.02, 0.05, 0.10]
ORDER_TYPES = ["taker", "maker"]
MAKER_PRICES = [0.85, 0.90, 0.92, 0.95]
TRADE_SIZE = 5


def run_grid_search(sessions, market_type=None):
    """Run grid search over all parameter combinations."""
    if market_type:
        sessions = [s for s in sessions if s.get("market_type") == market_type]

    results = []

    for t_off, min_d, order_type in product(T_OFFSETS, MIN_DELTAS, ORDER_TYPES):
        if order_type == "maker":
            for maker_price in MAKER_PRICES:
                config = {
                    "t_offset": t_off,
                    "min_delta": min_d,
                    "trade_size": TRADE_SIZE,
                    "order_type": order_type,
                    "maker_price": maker_price,
                }
                trades, stats = run_backtest(sessions, config)
                results.append({"config": config, "stats": stats})
        else:
            config = {
                "t_offset": t_off,
                "min_delta": min_d,
                "trade_size": TRADE_SIZE,
                "order_type": order_type,
            }
            trades, stats = run_backtest(sessions, config)
            results.append({"config": config, "stats": stats})

    # Sort by total_pnl descending
    results.sort(key=lambda r: r["stats"].get("total_pnl", 0), reverse=True)
    return results


if __name__ == "__main__":
    data_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "sessions")
    sessions = load_sessions(data_dir)
    print(f"Loaded {len(sessions)} sessions")

    if len(sessions) < 5:
        print("Need at least 5 sessions for meaningful grid search. Collect more data first.")
        sys.exit(0)

    results = run_grid_search(sessions)

    print(f"\nTop 10 configurations:")
    print(f"{'T-offset':>8} {'MinDelta':>8} {'Type':>6} {'WinRate':>8} {'PnL':>8} {'Trades':>6} {'PF':>6}")
    print("-" * 60)
    for r in results[:10]:
        c = r["config"]
        s = r["stats"]
        if s["total"] == 0:
            continue
        print(
            f"{c['t_offset']:>8}s {c['min_delta']:>8.2f} {c['order_type']:>6} "
            f"{s['win_rate']:>7.1f}% ${s['total_pnl']:>7.2f} {s['total']:>6} {s['profit_factor']:>5.1f}x"
        )
