"""Dashboard HTTP server with API endpoints."""

import json
import os
import sys
import time
import asyncio
from aiohttp import web

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"))

from analyzer.sniper_analysis import (
    load_sessions,
    depth_vs_accuracy,
    depth_vs_token_price,
    depth_vs_ev,
    scatter_delta_vs_price,
    heatmap_delta_time_accuracy,
    summary_stats,
)
from analyzer.latency_bench import measure_latency, load_latency_history, min_safe_t_offset
from analyzer.fee_calculator import (
    taker_fee,
    breakeven_accuracy_taker,
    breakeven_accuracy_maker,
    ev_taker,
    ev_maker,
)
from bot.backtest import run_backtest
from bot.grid_search import run_grid_search
from bot.trade_logger import TradeLogger
from bot.live_bot import BotConfig, TRADES_FILE as BOT_TRADES_FILE, STATE_FILE as BOT_STATE_FILE
from bot.joystick import (
    JoystickConfig,
    TRADES_FILE as JOY_TRADES_FILE,
    STATE_FILE as JOY_STATE_FILE,
)
from bot.joystick_live import (
    JoystickLiveConfig,
    TRADES_FILE as JOYL_TRADES_FILE,
    STATE_FILE as JOYL_STATE_FILE,
)
from bot.scalper_live import (
    ScalperLiveConfig,
    TRADES_FILE as SCALPL_TRADES_FILE,
    STATE_FILE as SCALPL_STATE_FILE,
)
from bot.scalper_live_eth import (
    ScalperLiveEthConfig,
    TRADES_FILE as SCALPL_ETH_TRADES_FILE,
    STATE_FILE as SCALPL_ETH_STATE_FILE,
)
from dashboard.prophet_routes import attach_prophet_routes
from dashboard.sniper_m5_routes import attach_sniper_m5_routes
from bot.scalper_15m import (
    Scalper15mConfig,
    TRADES_FILE as SCALP15_TRADES_FILE,
    STATE_FILE as SCALP15_STATE_FILE,
    CMD_FILE as SCALP15_CMD_FILE,
)

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(BASE_DIR, "data", "sessions")
DASHBOARD_DIR = os.path.dirname(os.path.abspath(__file__))

trade_logger = TradeLogger()


async def index(request):
    return web.FileResponse(os.path.join(DASHBOARD_DIR, "index.html"))


async def api_collector_stats(request):
    """Detailed data collection statistics."""
    import glob as _glob
    import time as _time

    files = sorted(_glob.glob(os.path.join(DATA_DIR, "*.json")))
    sessions = []
    for f in files:
        try:
            with open(f) as fh:
                s = json.load(fh)
            sessions.append(s)
        except Exception:
            continue

    # Group by market type
    groups = {"15m": [], "5m": []}
    for s in sessions:
        mt = s.get("market_type")
        if mt in groups:
            groups[mt].append(s)

    def analyze_group(group_sessions, expected_ticks, window_sec):
        if not group_sessions:
            return {
                "total": 0, "completed": 0, "active": 0,
                "total_ticks_collected": 0, "total_ticks_expected": 0,
                "coverage_pct": 0, "avg_ticks": 0,
                "sessions_full": 0, "sessions_partial": 0, "sessions_empty": 0,
                "clob_errors": 0, "clob_error_rate": 0,
                "missing_sessions": [], "missing_count": 0,
                "first_ts": None, "last_ts": None,
                "recent_bad": [],
            }

        completed = [s for s in group_sessions if s.get("outcome")]
        active = [s for s in group_sessions if not s.get("outcome")]

        total_ticks = sum(len(s.get("ticks", [])) for s in group_sessions)
        total_expected = len(completed) * expected_ticks + sum(
            min(len(s.get("ticks", [])), expected_ticks) for s in active
        )

        full = [s for s in completed if len(s.get("ticks", [])) >= expected_ticks * 0.95]
        partial = [s for s in completed if expected_ticks * 0.1 < len(s.get("ticks", [])) < expected_ticks * 0.95]
        empty = [s for s in completed if len(s.get("ticks", [])) <= expected_ticks * 0.1]

        # CLOB error rate: ticks with null up_mid
        clob_null = 0
        clob_total = 0
        for s in group_sessions:
            for t in s.get("ticks", []):
                clob_total += 1
                if t.get("up_mid") is None:
                    clob_null += 1

        # Missing session detection
        timestamps = sorted(s.get("ts_start", 0) for s in group_sessions)
        missing = []
        if len(timestamps) >= 2:
            first = timestamps[0]
            last = timestamps[-1]
            expected_tss = set(range(first, last + 1, window_sec))
            actual_tss = set(timestamps)
            missing_tss = sorted(expected_tss - actual_tss)
            missing = [
                {"ts": ts, "time": _time.strftime("%H:%M", _time.localtime(ts))}
                for ts in missing_tss[-20:]
            ]

        # Recent sessions with problems
        recent_bad = []
        for s in sorted(group_sessions, key=lambda x: x.get("ts_start", 0), reverse=True)[:30]:
            ticks = s.get("ticks", [])
            n = len(ticks)
            if not s.get("outcome"):
                continue
            if n < expected_ticks * 0.95:
                null_mid = sum(1 for t in ticks if t.get("up_mid") is None)
                recent_bad.append({
                    "slug": s.get("slug", ""),
                    "ts_start": s.get("ts_start"),
                    "time": _time.strftime("%H:%M", _time.localtime(s.get("ts_start", 0))),
                    "ticks": n,
                    "expected": expected_ticks,
                    "coverage_pct": round(n / expected_ticks * 100, 1),
                    "clob_null": null_mid,
                    "outcome": s.get("outcome"),
                })

        return {
            "total": len(group_sessions),
            "completed": len(completed),
            "active": len(active),
            "total_ticks_collected": total_ticks,
            "total_ticks_expected": total_expected,
            "coverage_pct": round(total_ticks / total_expected * 100, 1) if total_expected else 0,
            "avg_ticks": round(total_ticks / len(group_sessions), 0) if group_sessions else 0,
            "expected_ticks": expected_ticks,
            "sessions_full": len(full),
            "sessions_partial": len(partial),
            "sessions_empty": len(empty),
            "clob_null_ticks": clob_null,
            "clob_total_ticks": clob_total,
            "clob_error_rate": round(clob_null / clob_total * 100, 2) if clob_total else 0,
            "missing_sessions": missing,
            "missing_count": len(missing),
            "first_ts": timestamps[0] if timestamps else None,
            "last_ts": timestamps[-1] if timestamps else None,
            "recent_bad": recent_bad[:10],
        }

    stats_15m = analyze_group(groups["15m"], 900, 900)
    stats_5m = analyze_group(groups["5m"], 300, 300)

    # Collector health from heartbeat (via bot state)
    bot_state = {}
    if os.path.exists(BOT_STATE_FILE):
        try:
            with open(BOT_STATE_FILE) as f:
                bot_state = json.load(f)
        except Exception:
            pass

    collector_alive = False
    hb_age = None
    if bot_state.get("last_heartbeat"):
        hb_age = _time.time() - bot_state["last_heartbeat"]
        collector_alive = hb_age < 10

    # Disk usage
    total_bytes = sum(os.path.getsize(f) for f in files if os.path.exists(f))

    return web.json_response({
        "m15": stats_15m,
        "m5": stats_5m,
        "total_files": len(files),
        "total_bytes": total_bytes,
        "total_mb": round(total_bytes / (1024 * 1024), 2),
        "collector_alive": collector_alive,
        "collector_heartbeat_age": round(hb_age, 1) if hb_age is not None else None,
        "bot_current_btc": bot_state.get("current_btc"),
        "bot_last_action": bot_state.get("last_action"),
        "now": _time.time(),
    })


async def api_summary(request):
    sessions = load_sessions(DATA_DIR)
    s15 = [s for s in sessions if s.get("market_type") == "15m"]
    s5 = [s for s in sessions if s.get("market_type") == "5m"]

    def stats(ss):
        if not ss:
            return {"total": 0, "up": 0, "down": 0}
        return {
            "total": len(ss),
            "up": sum(1 for s in ss if s.get("outcome") == "Up"),
            "down": sum(1 for s in ss if s.get("outcome") == "Down"),
        }

    # Count active (no outcome) from all sessions including incomplete
    import glob as _glob
    all_files = sorted(_glob.glob(os.path.join(DATA_DIR, "*.json")))
    active_15m = 0
    active_5m = 0
    for path in all_files:
        with open(path) as f:
            s = json.load(f)
        if not s.get("outcome"):
            if "15m" in s.get("slug", ""):
                active_15m += 1
            elif "5m" in s.get("slug", ""):
                active_5m += 1

    return web.json_response({
        **summary_stats(sessions),
        "m15": stats(s15),
        "m5": stats(s5),
        "active_15m": active_15m,
        "active_5m": active_5m,
    })


async def api_sessions(request):
    """List all sessions (metadata only), including active ones."""
    import glob as _glob
    sessions = []
    for path in sorted(_glob.glob(os.path.join(DATA_DIR, "*.json"))):
        with open(path) as f:
            sessions.append(json.load(f))
    result = []
    for s in sessions:
        result.append({
            "slug": s["slug"],
            "market_type": s.get("market_type"),
            "ts_start": s["ts_start"],
            "ts_end": s["ts_end"],
            "btc_open": s.get("btc_open"),
            "btc_close": s.get("btc_close"),
            "outcome": s.get("outcome"),
            "ticks_count": len(s.get("ticks", [])),
        })
    return web.json_response(result)


async def api_session_detail(request):
    slug = request.match_info["slug"]
    path = os.path.join(DATA_DIR, f"{slug}.json")
    if not os.path.exists(path):
        return web.json_response({"error": "not found"}, status=404)
    with open(path) as f:
        return web.json_response(json.load(f))


async def api_sniper_accuracy(request):
    market_type = request.query.get("type")
    sessions = load_sessions(DATA_DIR, market_type)
    return web.json_response(depth_vs_accuracy(sessions))


async def api_sniper_price(request):
    market_type = request.query.get("type")
    sessions = load_sessions(DATA_DIR, market_type)
    return web.json_response(depth_vs_token_price(sessions))


async def api_sniper_ev(request):
    """EV calculation — unified with deep API approach (mean mid price, per-trade calc)."""
    market_type = request.query.get("type")
    import glob as _glob
    sessions = []
    for path in sorted(_glob.glob(os.path.join(DATA_DIR, "*.json"))):
        with open(path) as f:
            s = json.load(f)
            if s.get("outcome") and len(s.get("ticks", [])) > 50:
                if market_type and s.get("market_type") != market_type:
                    continue
                sessions.append(s)

    t_offsets = list(range(5, 95, 5))  # 5, 10, 15, ..., 90 (1.5 min)
    result = {}
    for t_off in t_offsets:
        trades = []
        for s in sessions:
            dur = s["ts_end"] - s["ts_start"]
            idx = dur - t_off
            if idx < 0 or idx >= len(s["ticks"]):
                continue
            tick = s["ticks"][idx]
            delta = tick.get("btc_delta_pct", 0)
            if delta == 0:
                continue
            predicted = "Up" if delta > 0 else "Down"
            win = predicted == s["outcome"]
            price = tick.get(("up" if predicted == "Up" else "down") + "_mid")
            if price and 0 < price < 1:
                trades.append({"win": win, "price": price})

        if not trades:
            result[t_off] = None
            continue

        n = len(trades)
        wins = sum(1 for t in trades if t["win"])
        wr = wins / n
        avg_price = sum(t["price"] for t in trades) / n

        # Per-trade EV (same formula as deep API)
        ev_maker = sum((1.0 - t["price"]) if t["win"] else -t["price"] for t in trades) / n
        ev_taker = sum(
            (1.0 - t["price"] - 0.072 * t["price"] * (1 - t["price"])) if t["win"]
            else -(t["price"] + 0.072 * t["price"] * (1 - t["price"]))
            for t in trades
        ) / n

        result[t_off] = {
            "accuracy": round(wr * 100, 1),
            "median_price": round(avg_price, 4),
            "ev_taker": round(ev_taker * 100, 2),
            "ev_maker": round(ev_maker * 100, 2),
            "n": n,
        }

    return web.json_response(result)


async def api_sniper_reversal(request):
    """Reversal probability analysis:
    Given a BTC delta magnitude at checkpoint time, how often does the outcome match direction?
    Key insight: if by end of minute 4 BTC is +0.5%, what's the probability it stays Up?
    """
    import glob as _glob

    market_type = request.query.get("type", "5m")
    sessions = []
    for path in sorted(_glob.glob(os.path.join(DATA_DIR, "*.json"))):
        with open(path) as f:
            s = json.load(f)
            if s.get("outcome") and s.get("market_type") == market_type and len(s.get("ticks", [])) > 50:
                sessions.append(s)

    if not sessions:
        return web.json_response({"sessions": 0, "checkpoints": [], "data": []})

    # Checkpoint times as fractions of window duration
    checkpoints_pct = [0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.85, 0.90, 0.95, 0.98]
    # Delta magnitude buckets (absolute)
    delta_buckets = [
        (0.0, 0.01),
        (0.01, 0.02),
        (0.02, 0.03),
        (0.03, 0.05),
        (0.05, 0.075),
        (0.075, 0.10),
        (0.10, 0.15),
        (0.15, 0.25),
        (0.25, 0.50),
        (0.50, 2.0),
    ]

    # Result matrix: cells[cp_idx][bucket_idx] = {n, held, reversed, p_hold, median_price_winner}
    result_cells = []
    for cp_pct in checkpoints_pct:
        row = []
        for lo, hi in delta_buckets:
            n = 0
            held = 0  # sign of delta matches outcome
            prices_winner = []
            prices_at_cp = []  # price of direction token at checkpoint
            for s in sessions:
                ticks = s["ticks"]
                duration = s["ts_end"] - s["ts_start"]
                cp_idx = int(cp_pct * len(ticks))
                if cp_idx >= len(ticks):
                    cp_idx = len(ticks) - 1
                tick = ticks[cp_idx]
                delta = tick.get("btc_delta_pct", 0)
                abs_d = abs(delta)
                if abs_d < lo or abs_d >= hi:
                    continue
                n += 1
                predicted = "Up" if delta > 0 else "Down"
                if predicted == s["outcome"]:
                    held += 1
                # Price of direction token at checkpoint
                price_at_cp = tick.get(("up" if predicted == "Up" else "down") + "_mid")
                if price_at_cp:
                    prices_at_cp.append(price_at_cp)
                # Price of winning token (for reference)
                wp = tick.get(("up" if s["outcome"] == "Up" else "down") + "_mid")
                if wp:
                    prices_winner.append(wp)

            avg_entry = sum(prices_at_cp) / len(prices_at_cp) if prices_at_cp else None
            median_winner = sorted(prices_winner)[len(prices_winner)//2] if prices_winner else None

            row.append({
                "lo": lo, "hi": hi,
                "n": n,
                "held": held,
                "reversed": n - held,
                "p_hold": round(held / n, 3) if n else None,
                "p_reversal": round((n - held) / n, 3) if n else None,
                "avg_entry": round(avg_entry, 4) if avg_entry else None,
                "median_winner_price": round(median_winner, 4) if median_winner else None,
            })
        result_cells.append(row)

    return web.json_response({
        "market_type": market_type,
        "sessions": len(sessions),
        "checkpoints_pct": checkpoints_pct,
        "delta_buckets": [{"lo": lo, "hi": hi} for lo, hi in delta_buckets],
        "cells": result_cells,
    })


async def api_sniper_spread(request):
    """Return token price trajectories across all sessions for scatter plot.
    Each session contributes a normalized timeline of token prices.
    """
    import glob as _glob
    market_type = request.query.get("type", "5m")
    max_sessions = int(request.query.get("limit", "50"))

    sessions = []
    for path in sorted(_glob.glob(os.path.join(DATA_DIR, "*.json")), reverse=True):
        if len(sessions) >= max_sessions:
            break
        with open(path) as f:
            s = json.load(f)
            if s.get("outcome") and s.get("market_type") == market_type and len(s.get("ticks", [])) > 50:
                sessions.append(s)

    # Sample each session into N points (aligned to session duration)
    N_POINTS = 60
    trajectories = []

    for s in sessions:
        ticks = s["ticks"]
        duration = s["ts_end"] - s["ts_start"]
        if duration <= 0:
            continue

        # Sample at evenly-spaced points
        up_traj = []
        down_traj = []
        for i in range(N_POINTS):
            t_frac = i / (N_POINTS - 1)
            tick_idx = min(int(t_frac * len(ticks)), len(ticks) - 1)
            tick = ticks[tick_idx]
            up_traj.append(tick.get("up_mid"))
            down_traj.append(tick.get("down_mid"))

        trajectories.append({
            "slug": s["slug"],
            "outcome": s["outcome"],
            "up_traj": up_traj,
            "down_traj": down_traj,
            "btc_open": s.get("btc_open"),
            "btc_close": s.get("btc_close"),
        })

    return web.json_response({
        "market_type": market_type,
        "n_sessions": len(trajectories),
        "n_points": N_POINTS,
        "trajectories": trajectories,
    })


async def api_sniper_deep(request):
    """Comprehensive sniper analysis with trade simulation."""
    import glob as _glob
    market_type = request.query.get("type")
    custom_delta = request.query.get("min_delta")
    sessions = []
    for path in sorted(_glob.glob(os.path.join(DATA_DIR, "*.json"))):
        with open(path) as f:
            s = json.load(f)
            if s.get("outcome") and len(s.get("ticks", [])) > 50:
                if market_type and s.get("market_type") != market_type:
                    continue
                sessions.append(s)

    t_offsets = list(range(5, 95, 5))  # 5, 10, 15, ..., 90
    delta_thresholds = [0.0, 0.005, 0.01, 0.02, 0.05, 0.1]
    # Inject custom delta if provided
    if custom_delta is not None:
        try:
            cd = float(custom_delta)
            if cd >= 0 and cd not in delta_thresholds:
                delta_thresholds.append(cd)
                delta_thresholds.sort()
        except (ValueError, TypeError):
            pass
    analysis = []

    for t_off in t_offsets:
        for min_d in delta_thresholds:
            trades = []
            for s in sessions:
                dur = s["ts_end"] - s["ts_start"]
                idx = dur - t_off
                if idx < 0 or idx >= len(s["ticks"]):
                    continue
                tick = s["ticks"][idx]
                delta = tick.get("btc_delta_pct", 0)
                if abs(delta) < min_d:
                    continue
                predicted = "Up" if delta > 0 else "Down"
                win = predicted == s["outcome"]

                # Entry price: use mid (ask is often null in our data)
                if predicted == "Up":
                    price = tick.get("up_mid")
                else:
                    price = tick.get("down_mid")

                if price and 0 < price < 1:
                    fee_taker = 0.072 * price * (1 - price)
                    pnl_taker = (1.0 - price - fee_taker) if win else -(price + fee_taker)
                    pnl_maker = (1.0 - price) if win else -price
                    trades.append({
                        "win": win,
                        "entry_ask": round(price, 4),
                        "entry_mid": round(price, 4),
                        "delta": round(abs(delta), 4),
                        "fee": round(fee_taker, 4),
                        "pnl_taker": round(pnl_taker, 4),
                        "pnl_maker": round(pnl_maker, 4),
                        "slug": s["slug"],
                        "outcome": s["outcome"],
                        "predicted": predicted,
                    })

            if not trades:
                continue

            n = len(trades)
            wins = sum(1 for t in trades if t["win"])
            wr = wins / n
            avg_entry = sum(t["entry_ask"] for t in trades) / n
            total_pnl_taker = sum(t["pnl_taker"] for t in trades)
            total_pnl_maker = sum(t["pnl_maker"] for t in trades)
            ev_taker = total_pnl_taker / n
            ev_maker = total_pnl_maker / n

            # Kelly criterion for optimal sizing
            avg_win_taker = sum(t["pnl_taker"] for t in trades if t["win"]) / wins if wins else 0
            avg_loss_taker = abs(sum(t["pnl_taker"] for t in trades if not t["win"]) / (n - wins)) if (n - wins) else 0.01
            b = avg_win_taker / avg_loss_taker if avg_loss_taker > 0 else 0
            kelly = (wr * b - (1 - wr)) / b if b > 0 else 0
            kelly = max(0, min(kelly, 0.5))  # cap at 50%

            analysis.append({
                "t_offset": t_off,
                "min_delta": min_d,
                "n": n,
                "wins": wins,
                "win_rate": round(wr * 100, 1),
                "avg_entry": round(avg_entry, 4),
                "ev_taker_share": round(ev_taker, 4),
                "ev_maker_share": round(ev_maker, 4),
                "ev_taker_5sh": round(ev_taker * 5, 3),
                "ev_maker_5sh": round(ev_maker * 5, 3),
                "total_pnl_taker": round(total_pnl_taker, 3),
                "total_pnl_maker": round(total_pnl_maker, 3),
                "kelly_pct": round(kelly * 100, 1),
                "trades": trades,
            })

    # Sort by EV maker desc
    analysis.sort(key=lambda x: x["ev_maker_share"], reverse=True)

    # Best recommendation
    best = analysis[0] if analysis else None

    return web.json_response({
        "total_sessions": len(sessions),
        "analysis": [{k: v for k, v in a.items() if k != "trades"} for a in analysis],
        "best": {k: v for k, v in best.items() if k != "trades"} if best else None,
        # Include trades only for best config
        "best_trades": best["trades"] if best else [],
    })


async def api_compare(request):
    """Side-by-side comparison of 15m vs 5m with verdict."""
    import glob as _glob

    def analyze_type(market_type):
        sessions = load_sessions(DATA_DIR, market_type)
        if not sessions:
            return None
        t_offsets = [5, 10, 15, 20, 30, 60]
        rows = []
        for t_off in t_offsets:
            trades = []
            for s in sessions:
                dur = s["ts_end"] - s["ts_start"]
                idx = dur - t_off
                if idx < 0 or idx >= len(s["ticks"]):
                    continue
                tick = s["ticks"][idx]
                delta = tick.get("btc_delta_pct", 0)
                if delta == 0:
                    continue
                predicted = "Up" if delta > 0 else "Down"
                win = predicted == s["outcome"]
                if predicted == "Up":
                    price = tick.get("up_mid")
                else:
                    price = tick.get("down_mid")
                if price and 0 < price < 1:
                    fee = 0.072 * price * (1 - price)
                    pnl_t = (1.0 - price - fee) if win else -(price + fee)
                    pnl_m = (1.0 - price) if win else -price
                    trades.append({"win": win, "price": price, "pnl_t": pnl_t, "pnl_m": pnl_m, "delta": abs(delta)})
            if not trades:
                continue
            n = len(trades)
            wr = sum(1 for t in trades if t["win"]) / n
            avg_p = sum(t["price"] for t in trades) / n
            ev_t = sum(t["pnl_t"] for t in trades) / n
            ev_m = sum(t["pnl_m"] for t in trades) / n
            avg_d = sum(t["delta"] for t in trades) / n
            rows.append({
                "t_offset": t_off,
                "n": n, "win_rate": round(wr * 100, 1),
                "avg_price": round(avg_p, 4), "margin": round((1 - avg_p) * 100, 1),
                "ev_taker": round(ev_t * 100, 2), "ev_maker": round(ev_m * 100, 2),
                "avg_delta": round(avg_d, 3),
            })

        # Summary stats
        outcomes = [s["outcome"] for s in sessions]
        avg_ticks = sum(len(s.get("ticks", [])) for s in sessions) / len(sessions)
        reversals = 0
        for s in sessions:
            ticks = s["ticks"]
            if len(ticks) < 30:
                continue
            mid = ticks[len(ticks) // 2]
            d_mid = mid.get("btc_delta_pct", 0)
            d_end = ticks[-1].get("btc_delta_pct", 0)
            if d_mid != 0 and d_end != 0 and (d_mid > 0) != (d_end > 0):
                reversals += 1

        return {
            "total": len(sessions),
            "up": outcomes.count("Up"),
            "down": outcomes.count("Down"),
            "avg_ticks": round(avg_ticks),
            "reversal_rate": round(reversals / len(sessions) * 100, 1) if sessions else 0,
            "rows": rows,
        }

    r15 = analyze_type("15m")
    r5 = analyze_type("5m")

    return web.json_response({"m15": r15, "m5": r5})


# ===== BACKGROUND STRATEGY ENGINE =====
import threading

_strategy_cache = {"result": None, "updated_at": None, "computing": False}


def _compute_strategies():
    """Heavy computation: test ALL strategy combos."""
    import glob as _glob
    import time as _time
    from math import log as _math_log, exp as _math_exp

    sessions = []
    for path in sorted(_glob.glob(os.path.join(DATA_DIR, "*.json"))):
        with open(path) as f:
            s = json.load(f)
            if s.get("outcome") and len(s.get("ticks", [])) > 50:
                sessions.append(s)

    if not sessions:
        return {"strategies": [], "total_sessions": 0, "updated_at": _time.time()}

    t_offsets = list(range(5, 95, 5))  # 5, 10, 15, ..., 90 (1.5 min)
    min_deltas = [0, 0.005, 0.01, 0.02, 0.05, 0.1]
    max_prices = [1.0, 0.99, 0.97, 0.95, 0.93, 0.90, 0.85, 0.80]
    order_types = [
        {"label": "Taker", "fee_mult": 0.072},
        {"label": "Maker", "fee_mult": 0.0},
    ]
    market_types = [None, "15m", "5m"]

    strategies = []
    strat_id = 0

    for mtype in market_types:
        pool = sessions if not mtype else [s for s in sessions if s.get("market_type") == mtype]
        if not pool:
            continue
        mtype_label = mtype or "all"

        for t_off in t_offsets:
            for min_d in min_deltas:
                # Gather all potential trades for this T-offset + delta
                raw_trades = []
                for s in pool:
                    dur = s["ts_end"] - s["ts_start"]
                    idx = dur - t_off
                    if idx < 0 or idx >= len(s["ticks"]):
                        continue
                    tick = s["ticks"][idx]
                    delta = tick.get("btc_delta_pct", 0)
                    if abs(delta) < min_d:
                        continue
                    predicted = "Up" if delta > 0 else "Down"
                    win = predicted == s["outcome"]
                    if predicted == "Up":
                        price = tick.get("up_mid")
                    else:
                        price = tick.get("down_mid")
                    if price and 0 < price < 1:
                        raw_trades.append({"win": win, "price": price, "delta": abs(delta)})

                if not raw_trades:
                    continue

                for max_p in max_prices:
                    trades = [t for t in raw_trades if t["price"] <= max_p]
                    if len(trades) < 2:
                        continue

                    n = len(trades)
                    wins = sum(1 for t in trades if t["win"])
                    wr = wins / n

                    for ot in order_types:
                        fee_m = ot["fee_mult"]
                        pnls = []
                        for t in trades:
                            fee = fee_m * t["price"] * (1 - t["price"])
                            if t["win"]:
                                pnls.append(1.0 - t["price"] - fee)
                            else:
                                pnls.append(-(t["price"] + fee))

                        total_pnl = sum(pnls)
                        ev = total_pnl / n
                        avg_entry = sum(t["price"] for t in trades) / n

                        # Sharpe-like: ev / std
                        if len(pnls) > 1:
                            mean_p = sum(pnls) / len(pnls)
                            std_p = (sum((p - mean_p) ** 2 for p in pnls) / (len(pnls) - 1)) ** 0.5
                            sharpe = ev / std_p if std_p > 0 else 0
                        else:
                            sharpe = 0

                        # Bayesian-adjusted WR: add 1 virtual loss to prevent 100% WR overfit
                        wr_adj = wins / (n + 1)

                        # Kelly with adjusted WR
                        wins_pnl = [p for p in pnls if p > 0]
                        loss_pnl = [p for p in pnls if p <= 0]
                        avg_w = sum(wins_pnl) / len(wins_pnl) if wins_pnl else 0
                        avg_l = abs(sum(loss_pnl) / len(loss_pnl)) if loss_pnl else avg_entry  # if no losses, use entry price
                        b = avg_w / avg_l if avg_l > 0 else 0
                        kelly = max(0, min((wr_adj * b - (1 - wr_adj)) / b if b > 0 else 0, 0.25))  # cap at 25%

                        # Score = EV * sqrt(n) * kelly (penalize low sample)
                        score = ev * (n ** 0.5) * max(kelly, 0.01)

                        strat_id += 1
                        strategies.append({
                            "id": strat_id,
                            "_pool": len(pool),
                            "market": mtype_label,
                            "t_offset": t_off,
                            "min_delta": min_d,
                            "max_price": max_p,
                            "order_type": ot["label"],
                            "n": n,
                            "wins": wins,
                            "win_rate": round(wr * 100, 1),
                            "avg_entry": round(avg_entry, 4),
                            "margin": round((1 - avg_entry) * 100, 1),
                            "ev_per_share": round(ev, 5),
                            "ev_cents": round(ev * 100, 2),
                            "total_pnl": round(total_pnl, 4),
                            "kelly": round(kelly * 100, 1),
                            "sharpe": round(sharpe, 3),
                            "score": round(score, 5),
                        })

    # Calculate observation period and daily projections
    all_ts = [s["ts_start"] for s in sessions]
    obs_hours = (max(all_ts) - min(all_ts)) / 3600 if len(all_ts) > 1 else 24
    obs_days = max(obs_hours / 24, 0.1)

    n_15m = len([s for s in sessions if s.get("market_type") == "15m"])
    n_5m = len([s for s in sessions if s.get("market_type") == "5m"])
    markets_per_day_15m = 96  # 24h * 4
    markets_per_day_5m = 288  # 24h * 12

    for st in strategies:
        # How many trades per day would this strategy produce?
        if st["market"] == "15m":
            pool_size = n_15m
            mkts_day = markets_per_day_15m
        elif st["market"] == "5m":
            pool_size = n_5m
            mkts_day = markets_per_day_5m
        else:
            pool_size = len(sessions)
            mkts_day = markets_per_day_15m + markets_per_day_5m

        hit_rate = st["n"] / pool_size if pool_size > 0 else 0
        trades_per_day = hit_rate * mkts_day

        # Daily EV (fixed sizing, per share)
        daily_ev_fixed = trades_per_day * st["ev_per_share"]

        # Daily bank growth with Half-Kelly compounding
        # Use Bayesian-adjusted WR for realistic projection
        kelly_frac = st["kelly"] / 100
        half_kelly = kelly_frac * 0.5
        wr_raw = st["win_rate"] / 100
        wr_adj = (st["wins"]) / (st["n"] + 1)  # Bayesian: add 1 virtual loss
        avg_p = st["avg_entry"] if st["avg_entry"] > 0 else 0.5

        if half_kelly > 0 and avg_p > 0:
            win_mult = 1 + half_kelly * (1 - avg_p) / avg_p
            loss_mult = 1 - half_kelly
            if win_mult > 0 and loss_mult > 0:
                log_growth = wr_adj * _math_log(win_mult) + (1 - wr_adj) * _math_log(loss_mult)
            else:
                log_growth = -1
            daily_log = trades_per_day * log_growth
            # Cap at 200%/day to prevent absurd projections
            daily_growth_pct = min((_math_exp(min(daily_log, 2)) - 1) * 100, 200)
        else:
            daily_growth_pct = 0

        st["hit_rate"] = round(hit_rate * 100, 1)
        st["trades_per_day"] = round(trades_per_day, 1)
        st["daily_ev_fixed"] = round(daily_ev_fixed, 4)
        st["daily_growth_pct"] = round(daily_growth_pct, 2)

    # Filter: require minimum 5 trades
    strategies = [s for s in strategies if s["n"] >= 5]

    # Confidence = how much we trust this sample
    # At n=5: 11%, n=10: 37%, n=20: 55%, n=50: 72%, n=100: 80%
    for s in strategies:
        confidence = max(0, 1 - 3 / (s["n"] ** 0.5))
        s["confidence"] = round(confidence * 100, 0)
        s["daily_growth_adj"] = round(s["daily_growth_pct"] * confidence, 2)

    # Additional sanity: if daily_growth_adj > 100%, likely overfit
    for s in strategies:
        if s["daily_growth_adj"] > 100:
            s["_warning"] = "overfit"

    # Rank by adjusted daily growth
    strategies.sort(key=lambda x: x["daily_growth_adj"], reverse=True)

    for i, s in enumerate(strategies):
        s["rank"] = i + 1

    return {
        "strategies": strategies[:200],
        "total_tested": len(strategies),
        "total_sessions": len(sessions),
        "sessions_15m": n_15m,
        "sessions_5m": n_5m,
        "obs_hours": round(obs_hours, 1),
        "obs_days": round(obs_days, 2),
        "updated_at": _time.time(),
    }


def _bg_compute():
    _strategy_cache["computing"] = True
    try:
        result = _compute_strategies()
        _strategy_cache["result"] = result
        _strategy_cache["updated_at"] = result["updated_at"]
    finally:
        _strategy_cache["computing"] = False


async def api_strategies(request):
    """Return cached strategy results, with optional market/min_delta filter."""
    import time as _time

    market_filter = request.query.get("market")  # "5m", "15m", or None
    min_delta_filter = request.query.get("min_delta")  # float or None

    # If no cache or stale > 5 min, recompute in background
    if (
        _strategy_cache["result"] is None
        or _strategy_cache["updated_at"] is None
        or (_time.time() - _strategy_cache["updated_at"]) > 300
    ):
        if not _strategy_cache["computing"]:
            t = threading.Thread(target=_bg_compute, daemon=True)
            t.start()

    if _strategy_cache["result"] is None:
        _bg_compute()

    result_full = _strategy_cache["result"] or {"strategies": [], "total_tested": 0}
    result = dict(result_full)  # shallow copy
    strategies = list(result.get("strategies", []))

    # Apply filters
    if market_filter:
        strategies = [s for s in strategies if s.get("market") == market_filter]
    if min_delta_filter is not None:
        try:
            md = float(min_delta_filter)
            strategies = [s for s in strategies if abs(s.get("min_delta", 0) - md) < 1e-9]
        except (ValueError, TypeError):
            pass

    # Re-rank filtered subset by daily_growth_adj
    strategies.sort(key=lambda x: x.get("daily_growth_adj", 0), reverse=True)
    for i, s in enumerate(strategies):
        s["rank"] = i + 1

    result["strategies"] = strategies[:200]
    result["filtered_count"] = len(strategies)
    result["computing"] = _strategy_cache["computing"]
    return web.json_response(result)


async def api_strategies_refresh(request):
    """Force refresh strategies."""
    if not _strategy_cache["computing"]:
        t = threading.Thread(target=_bg_compute, daemon=True)
        t.start()
    return web.json_response({"status": "computing"})


async def api_scatter(request):
    market_type = request.query.get("type")
    sessions = load_sessions(DATA_DIR, market_type)
    return web.json_response(scatter_delta_vs_price(sessions))


async def api_heatmap(request):
    market_type = request.query.get("type")
    sessions = load_sessions(DATA_DIR, market_type)
    return web.json_response(heatmap_delta_time_accuracy(sessions))


async def api_backtest(request):
    data = await request.json()
    sessions = load_sessions(DATA_DIR, data.get("market_type"))
    config = {
        "t_offset": int(data.get("t_offset", 15)),
        "min_delta": float(data.get("min_delta", 0.01)),
        "trade_size": int(data.get("trade_size", 5)),
        "order_type": data.get("order_type", "taker"),
        "maker_price": float(data.get("maker_price", 0.90)),
    }
    trades, stats = run_backtest(sessions, config)
    return web.json_response({"trades": trades[-100:], "stats": stats})


async def api_grid_search(request):
    market_type = request.query.get("type")
    sessions = load_sessions(DATA_DIR, market_type)
    results = run_grid_search(sessions, market_type)
    return web.json_response(results[:50])


async def api_latency(request):
    result = measure_latency()
    result["min_safe_t"] = min_safe_t_offset(result["rtt_clob_ms"])
    return web.json_response(result)


async def api_network_status(request):
    """Return reachability + latency for VPN (local SOCKS) and Polymarket CLOB.

    Light-weight: TCP-connect to VPN port, HTTPS GET to CLOB for Polymarket.
    Used by the Home dashboard.
    """
    import socket, time, urllib.request, ssl
    out = {
        "vpn":        {"reachable": False, "latency_ms": None, "host": "127.0.0.1:1080"},
        "polymarket": {"reachable": False, "latency_ms": None, "host": "clob.polymarket.com"},
        "ts": int(time.time()),
    }

    # VPN — TCP connect to local SOCKS proxy
    try:
        t0 = time.time()
        s = socket.create_connection(("127.0.0.1", 1080), timeout=1.5)
        s.close()
        out["vpn"]["reachable"]  = True
        out["vpn"]["latency_ms"] = round((time.time() - t0) * 1000, 1)
    except Exception as e:
        out["vpn"]["error"] = str(e)[:80]

    # Polymarket CLOB
    try:
        t0 = time.time()
        req = urllib.request.Request("https://clob.polymarket.com/ok",
                                     headers={"User-Agent": "sniper-dash/1"})
        with urllib.request.urlopen(req, timeout=3,
                                    context=ssl.create_default_context()) as r:
            r.read(16)
        out["polymarket"]["reachable"]  = True
        out["polymarket"]["latency_ms"] = round((time.time() - t0) * 1000, 1)
    except Exception as e:
        out["polymarket"]["error"] = str(e)[:80]

    return web.json_response(out)


async def api_latency_history(request):
    history = load_latency_history()
    return web.json_response(history[-1000:])


def _load_trades_file(path):
    if not os.path.exists(path):
        return []
    try:
        with open(path) as f:
            return json.load(f) or []
    except Exception:
        return []


def _aggregate_real_today(trades):
    """Aggregate real (non-paper) settled trades since UTC midnight."""
    import time as _t
    now = _t.time()
    # UTC midnight of today
    day_start = now - (now % 86400)
    pnl = 0.0
    wins = losses = count = 0
    for t in trades:
        if t.get("paper") is not False:     # only real
            continue
        if t.get("status") != "settled":
            continue
        if (t.get("exited_at") or t.get("entered_at") or 0) < day_start:
            continue
        pnl += float(t.get("pnl") or 0)
        count += 1
        won = t.get("won")
        if won is True:
            wins += 1
        elif won is False:
            losses += 1
    wr = None
    if wins + losses > 0:
        wr = round(100.0 * wins / (wins + losses), 1)
    return {
        "pnl_today":    round(pnl, 2),
        "trades_today": count,
        "wins_today":   wins,
        "losses_today": losses,
        "winrate":      wr,
    }


_pmpnl_cache = {"data": None, "updated_at": 0}


async def _polymarket_pnl_today(funder: str):
    """Fetch today's P&L from Polymarket's user-pnl API.

    Uses https://user-pnl-api.polymarket.com/user-pnl with interval=1d and
    returns (last_point - first_point) which equals the 24h P&L delta as
    shown in the Polymarket UI ("Profit/Loss" on profile page).
    Returns None on any failure so the caller can fall back.
    """
    import time as _t
    import aiohttp
    # 20s cache is plenty — the UI polls every 10s.
    if _pmpnl_cache["data"] is not None and (_t.time() - _pmpnl_cache["updated_at"]) < 20:
        return _pmpnl_cache["data"]
    if not funder or not funder.startswith("0x"):
        return None
    url = f"https://user-pnl-api.polymarket.com/user-pnl?user_address={funder}&interval=1d&fidelity=1h"
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(url, timeout=aiohttp.ClientTimeout(total=6)) as resp:
                if resp.status != 200:
                    return None
                data = await resp.json()
        pts = data if isinstance(data, list) else data.get("points") or data.get("data") or []
        if not pts:
            return None
        def _val(p):
            if isinstance(p, dict):
                return p.get("p") if "p" in p else p.get("value", p.get("pnl"))
            return None
        first = _val(pts[0])
        last  = _val(pts[-1])
        if first is None or last is None:
            return None
        pnl = round(float(last) - float(first), 2)
        _pmpnl_cache["data"] = pnl
        _pmpnl_cache["updated_at"] = _t.time()
        return pnl
    except Exception:
        return None


async def api_home_summary(request):
    """One-shot aggregate for the Home dashboard: portfolio + per-bot real metrics.

    Returns Polymarket-sourced USDC/equity and real-only today's PnL/winrate
    per strategy (keyed by route: btc/m5, btc/m15, ...).
    """
    # 1. Portfolio (reuse cached endpoint data via direct function call)
    class _DummyReq:
        query = {}
    try:
        p_resp = await api_portfolio(_DummyReq())
        portfolio = json.loads(p_resp.body.decode())
    except Exception as e:
        portfolio = {"error": str(e)[:120]}

    # 2. Per-bot real trades today
    bots = {
        "btc/m5":  _aggregate_real_today(_load_trades_file(SCALPL_TRADES_FILE)),
        "btc/m15": _aggregate_real_today(_load_trades_file(SCALP15_TRADES_FILE)),
    }

    # 3. Global PnL today — prefer Polymarket's own Profit/Loss reading, fall
    #    back to summing per-bot real-trade PnL if the external API is down.
    funder = os.getenv("FUNDER", "").strip()
    pm_pnl_today = await _polymarket_pnl_today(funder)
    bots_pnl_today = round(sum((b.get("pnl_today") or 0) for b in bots.values()), 2)
    total_pnl_today = pm_pnl_today if pm_pnl_today is not None else bots_pnl_today
    total_trades_today = sum((b.get("trades_today") or 0) for b in bots.values())
    total_wins = sum((b.get("wins_today") or 0) for b in bots.values())
    total_losses = sum((b.get("losses_today") or 0) for b in bots.values())
    total_wr = round(100.0 * total_wins / (total_wins + total_losses), 1) if (total_wins + total_losses) > 0 else None

    return web.json_response({
        "portfolio": {
            "usdc_balance":    portfolio.get("usdc_balance"),
            "portfolio_value": portfolio.get("portfolio_value"),
            "total":           portfolio.get("total"),
            "positions_count": portfolio.get("positions_count"),
            "btc_positions_count": portfolio.get("btc_positions_count"),
        },
        "totals": {
            "pnl_today":    total_pnl_today,
            "pnl_today_source": "polymarket" if pm_pnl_today is not None else "local_trades",
            "pnl_today_local": bots_pnl_today,
            "trades_today": total_trades_today,
            "winrate":      total_wr,
        },
        "bots": bots,
    })


async def api_fee_calc(request):
    price = float(request.query.get("price", 0.50))
    shares = int(request.query.get("shares", 5))
    fee = taker_fee(price, shares)
    return web.json_response({
        "price": price,
        "shares": shares,
        "taker_fee": round(fee, 4),
        "total_cost_taker": round(shares * price + fee, 4),
        "total_cost_maker": round(shares * price, 4),
        "breakeven_taker": round(breakeven_accuracy_taker(price) * 100, 1),
        "breakeven_maker": round(breakeven_accuracy_maker(price) * 100, 1),
        "ev_at_55pct_taker": round(ev_taker(0.55, price) * shares * 100, 2),
        "ev_at_55pct_maker": round(ev_maker(0.55, price) * shares * 100, 2),
    })


async def api_dryrun_trades(request):
    return web.json_response({
        "trades": trade_logger.get_trades(),
        "stats": trade_logger.get_stats(),
    })


# ===== BOT API =====
async def api_bot_state(request):
    """Current bot state."""
    state = {}
    if os.path.exists(BOT_STATE_FILE):
        try:
            with open(BOT_STATE_FILE) as f:
                state = json.load(f)
        except Exception:
            state = {}
    config = asdict_safe(BotConfig.load())
    trades = []
    if os.path.exists(BOT_TRADES_FILE):
        try:
            with open(BOT_TRADES_FILE) as f:
                trades = json.load(f)
        except Exception:
            pass
    # Recent trades, filtered by current mode
    recent = trades[-50:][::-1]
    return web.json_response({
        "state": state,
        "config": config,
        "recent_trades": recent,
    })


async def api_bot_config_get(request):
    return web.json_response(asdict_safe(BotConfig.load()))


async def api_bot_config_update(request):
    data = await request.json()
    config = BotConfig.load()
    # Only allow updating known fields
    allowed = set(BotConfig.__dataclass_fields__.keys())
    for k, v in data.items():
        if k in allowed:
            # Type-coerce
            field_type = BotConfig.__dataclass_fields__[k].type
            try:
                if field_type == bool:
                    v = bool(v)
                elif field_type == int:
                    v = int(v)
                elif field_type == float:
                    v = float(v)
                elif field_type == str:
                    v = str(v)
                setattr(config, k, v)
            except (ValueError, TypeError):
                pass
    config.save()
    return web.json_response({"ok": True, "config": asdict_safe(config)})


async def api_bot_toggle(request):
    """Quick toggle enabled on/off."""
    config = BotConfig.load()
    config.enabled = not config.enabled
    config.save()
    return web.json_response({"enabled": config.enabled})


async def api_bot_live_mode(request):
    """Switch to live mode (requires password confirmation)."""
    data = await request.json()
    password = data.get("password", "")
    # Simple protection — password stored in env
    required = os.getenv("BOT_LIVE_PASSWORD", "unlockbot")
    if password != required:
        return web.json_response({"ok": False, "error": "wrong password"}, status=401)
    config = BotConfig.load()
    config.paper_mode = False
    config.save()
    return web.json_response({"ok": True, "paper_mode": False})


async def api_bot_paper_mode(request):
    """Switch to paper mode (no confirmation)."""
    config = BotConfig.load()
    config.paper_mode = True
    config.save()
    return web.json_response({"ok": True, "paper_mode": True})


def asdict_safe(obj):
    from dataclasses import asdict
    try:
        return asdict(obj)
    except Exception:
        return {k: getattr(obj, k) for k in dir(obj) if not k.startswith("_")}


# ===== JOYSTICK API =====
async def api_joystick_state(request):
    state = {}
    if os.path.exists(JOY_STATE_FILE):
        try:
            with open(JOY_STATE_FILE) as f:
                state = json.load(f)
        except Exception:
            state = {}
    config = asdict_safe(JoystickConfig.load())
    trades = []
    if os.path.exists(JOY_TRADES_FILE):
        try:
            with open(JOY_TRADES_FILE) as f:
                trades = json.load(f)
        except Exception:
            pass
    recent = trades[-50:][::-1]
    return web.json_response({"state": state, "config": config, "recent_trades": recent})


async def api_joystick_config_get(request):
    return web.json_response(asdict_safe(JoystickConfig.load()))


async def api_joystick_config_update(request):
    data = await request.json()
    config = JoystickConfig.load()
    allowed = set(JoystickConfig.__dataclass_fields__.keys())
    for k, v in data.items():
        if k in allowed:
            field_type = JoystickConfig.__dataclass_fields__[k].type
            try:
                if field_type == bool:
                    v = bool(v)
                elif field_type == int:
                    v = int(v)
                elif field_type == float:
                    v = float(v)
                elif field_type == str:
                    v = str(v)
                setattr(config, k, v)
            except (ValueError, TypeError):
                pass
    config.save()
    return web.json_response({"ok": True, "config": asdict_safe(config)})


async def api_joystick_toggle(request):
    config = JoystickConfig.load()
    config.enabled = not config.enabled
    config.save()
    return web.json_response({"enabled": config.enabled})


async def api_joystick_live(request):
    data = await request.json()
    password = data.get("password", "")
    required = os.getenv("BOT_LIVE_PASSWORD", "unlockbot")
    if password != required:
        return web.json_response({"ok": False, "error": "wrong password"}, status=401)
    config = JoystickConfig.load()
    config.paper_mode = False
    config.save()
    return web.json_response({"ok": True, "paper_mode": False})


async def api_joystick_paper(request):
    config = JoystickConfig.load()
    config.paper_mode = True
    config.save()
    return web.json_response({"ok": True, "paper_mode": True})


# ===== POLYMARKET PORTFOLIO =====
_portfolio_cache = {"data": None, "updated_at": 0}


async def api_portfolio(request):
    """Fetch real Polymarket portfolio: USDC balance + positions (BTC only).

    Uses:
    - data-api.polymarket.com/positions?user={proxy_wallet}
    - data-api.polymarket.com/value?user={proxy_wallet}
    - Polygon RPC for on-chain USDC balance
    """
    import time as _time
    import aiohttp

    # Cache 10 sec unless force refresh
    force = request.query.get("force") == "1"
    if not force and _portfolio_cache["data"] and (_time.time() - _portfolio_cache["updated_at"]) < 10:
        return web.json_response(_portfolio_cache["data"])

    funder = os.getenv("FUNDER", "").strip()
    if not funder or not funder.startswith("0x"):
        return web.json_response({"error": "FUNDER not set in .env"}, status=400)

    result = {
        "address": funder,
        "usdc_balance": None,
        "portfolio_value": None,
        "total": None,
        "positions_count": 0,
        "btc_positions_count": 0,
        "btc_positions": [],
    }

    async with aiohttp.ClientSession() as session:
        timeout = aiohttp.ClientTimeout(total=8)

        # 1. USDC on-chain balance — try multiple public RPCs and both USDC addresses
        # USDC.e (bridged, what Polymarket uses): 0x2791bca1f2de4661ed88a30c99a7a9449aa84174
        # Native USDC (Circle): 0x3c499c542cef5e3811e1192ce70d8cc03d5c3359
        usdc_addresses = [
            "0x2791bca1f2de4661ed88a30c99a7a9449aa84174",  # USDC.e (primary for Polymarket)
            "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",  # native USDC
        ]
        rpcs = [
            "https://polygon-bor-rpc.publicnode.com",
            "https://polygon.drpc.org",
            "https://rpc.ankr.com/polygon",
            "https://1rpc.io/matic",
        ]
        addr_padded = funder[2:].lower().zfill(64)
        data_hex = "0x70a08231" + addr_padded
        usdc_e = None
        usdc_native = None
        for rpc in rpcs:
            try:
                for i, usdc_addr in enumerate(usdc_addresses):
                    async with session.post(
                        rpc,
                        json={"jsonrpc": "2.0", "method": "eth_call", "params": [{"to": usdc_addr, "data": data_hex}, "latest"], "id": 1},
                        timeout=timeout,
                    ) as resp:
                        rd = await resp.json()
                        if "result" in rd and rd["result"] not in (None, "0x"):
                            balance_raw = int(rd["result"], 16)
                            value = round(balance_raw / 1e6, 2)
                            if i == 0:
                                usdc_e = value
                            else:
                                usdc_native = value
                if usdc_e is not None or usdc_native is not None:
                    break
            except Exception:
                continue
        result["usdc_balance"] = usdc_e if usdc_e is not None else (usdc_native or 0)
        result["usdc_e"] = usdc_e
        result["usdc_native"] = usdc_native

        # 2. Positions from Polymarket data-api
        try:
            async with session.get(
                f"https://data-api.polymarket.com/positions?user={funder}&limit=50",
                timeout=timeout,
            ) as resp:
                if resp.status == 200:
                    positions = await resp.json()
                    if isinstance(positions, list):
                        result["positions_count"] = len(positions)
                        btc_pos = [
                            p for p in positions
                            if "btc" in (p.get("title", "") or "").lower()
                            or "btc-updown" in (p.get("slug", "") or "").lower()
                        ]
                        result["btc_positions_count"] = len(btc_pos)
                        result["btc_positions"] = [
                            {
                                # UI sync with round-trips works by matching
                                # `asset` (token_id) — if this field is
                                # dropped, every live round-trip row is
                                # labelled "нет на PM" even though the
                                # position really is on Polymarket.
                                "asset": p.get("asset"),
                                "conditionId": p.get("conditionId"),
                                "title": p.get("title"),
                                "slug": p.get("slug"),
                                "outcome": p.get("outcome"),
                                "size": p.get("size"),
                                "avgPrice": p.get("avgPrice"),
                                "curPrice": p.get("curPrice"),
                                "currentValue": p.get("currentValue"),
                                "initialValue": p.get("initialValue"),
                                "cashPnl": p.get("cashPnl"),
                                "percentPnl": p.get("percentPnl"),
                                "realizedPnl": p.get("realizedPnl"),
                                "redeemable": p.get("redeemable"),
                            }
                            for p in btc_pos
                        ]
        except Exception:
            pass

        # 3. Total portfolio value
        try:
            async with session.get(
                f"https://data-api.polymarket.com/value?user={funder}",
                timeout=timeout,
            ) as resp:
                if resp.status == 200:
                    v = await resp.json()
                    if isinstance(v, list) and v:
                        result["portfolio_value"] = v[0].get("value")
                    elif isinstance(v, dict):
                        result["portfolio_value"] = v.get("value")
        except Exception:
            pass

    # Total = USDC + portfolio value
    if result["usdc_balance"] is not None or result["portfolio_value"] is not None:
        result["total"] = round((result["usdc_balance"] or 0) + (result["portfolio_value"] or 0), 2)

    _portfolio_cache["data"] = result
    _portfolio_cache["updated_at"] = _time.time()
    return web.json_response(result)


# ===== JOYSTICK LIVE API =====
async def api_joy_live_state(request):
    state = {}
    if os.path.exists(JOYL_STATE_FILE):
        try:
            with open(JOYL_STATE_FILE) as f:
                state = json.load(f)
        except Exception:
            state = {}
    config = asdict_safe(JoystickLiveConfig.load())
    trades = []
    if os.path.exists(JOYL_TRADES_FILE):
        try:
            with open(JOYL_TRADES_FILE) as f:
                trades = json.load(f)
        except Exception:
            pass
    recent = trades[-50:][::-1]
    return web.json_response({"state": state, "config": config, "recent_trades": recent})


async def api_joy_live_config_get(request):
    return web.json_response(asdict_safe(JoystickLiveConfig.load()))


async def api_joy_live_config_update(request):
    data = await request.json()
    config = JoystickLiveConfig.load()
    allowed = set(JoystickLiveConfig.__dataclass_fields__.keys())
    for k, v in data.items():
        if k in allowed:
            field_type = JoystickLiveConfig.__dataclass_fields__[k].type
            try:
                if field_type == bool:
                    v = bool(v)
                elif field_type == int:
                    v = int(v)
                elif field_type == float:
                    v = float(v)
                elif field_type == str:
                    v = str(v)
                setattr(config, k, v)
            except (ValueError, TypeError):
                pass
    config.save()
    return web.json_response({"ok": True, "config": asdict_safe(config)})


async def api_joy_live_toggle(request):
    config = JoystickLiveConfig.load()
    config.enabled = not config.enabled
    config.save()
    return web.json_response({"enabled": config.enabled})


async def api_joy_live_to_live(request):
    data = await request.json()
    password = data.get("password", "")
    required = os.getenv("BOT_LIVE_PASSWORD", "unlockbot")
    if password != required:
        return web.json_response({"ok": False, "error": "wrong password"}, status=401)
    config = JoystickLiveConfig.load()
    config.paper_mode = False
    config.save()
    return web.json_response({"ok": True, "paper_mode": False})


async def api_joy_live_to_paper(request):
    config = JoystickLiveConfig.load()
    config.paper_mode = True
    config.save()
    return web.json_response({"ok": True, "paper_mode": True})


# ===== SCALPER 15M API (clone of scalper_live for 15m market) =====
async def api_scalper_15m_state(request):
    state = {}
    if os.path.exists(SCALP15_STATE_FILE):
        try:
            with open(SCALP15_STATE_FILE) as f: state = json.load(f)
        except Exception: pass
    config = asdict_safe(Scalper15mConfig.load())
    trades = []
    if os.path.exists(SCALP15_TRADES_FILE):
        try:
            with open(SCALP15_TRADES_FILE) as f: trades = json.load(f)
        except Exception: pass
    return web.json_response({"state": state, "config": config, "recent_trades": trades[-100:][::-1]})

async def api_scalper_15m_config_update(request):
    data = await request.json()
    config = Scalper15mConfig.load()
    for k, v in data.items():
        if k in Scalper15mConfig.__dataclass_fields__:
            ft = Scalper15mConfig.__dataclass_fields__[k].type
            try:
                if ft == bool: v = bool(v)
                elif ft == int: v = int(v)
                elif ft == float: v = float(v)
                elif ft == str: v = str(v)
                setattr(config, k, v)
            except: pass
    config.save()
    return web.json_response({"ok": True})

async def api_scalper_15m_toggle(request):
    c = Scalper15mConfig.load(); c.enabled = not c.enabled; c.save()
    return web.json_response({"enabled": c.enabled})

async def api_scalper_15m_to_live(request):
    # Password check removed — UI uses a confirm() dialog instead.
    c = Scalper15mConfig.load(); c.paper_mode = False; c.save()
    return web.json_response({"ok":True})

async def api_scalper_15m_to_paper(request):
    c = Scalper15mConfig.load(); c.paper_mode = True; c.save()
    return web.json_response({"ok":True})


def _scalp15_write_cmd(cmd: str, **kwargs):
    os.makedirs(os.path.dirname(SCALP15_CMD_FILE), exist_ok=True)
    with open(SCALP15_CMD_FILE, "w") as f:
        json.dump({"cmd": cmd, **kwargs}, f)


async def api_scalper_15m_cancel_pending(request):
    _scalp15_write_cmd("cancel_pending")
    return web.json_response({"ok": True, "queued": "cancel_pending"})


async def api_scalper_15m_force_close(request):
    _scalp15_write_cmd("force_close")
    return web.json_response({"ok": True, "queued": "force_close"})


async def api_scalper_15m_reset_session(request):
    _scalp15_write_cmd("reset_session")
    return web.json_response({"ok": True, "queued": "reset_session"})


# ===== SCALPER LIVE API (clone) =====
_pm_trades_cache = {"data": [], "updated_at": 0}

async def _fetch_pm_trades_btc5m(limit: int = 80):
    """Pull user's real executed trades from Polymarket data-api,
    keep only BTC 5m Up/Down markets, newest first. Cached 5s."""
    import time as _time, aiohttp
    if _pm_trades_cache["data"] and (_time.time() - _pm_trades_cache["updated_at"]) < 5:
        return _pm_trades_cache["data"]
    funder = os.getenv("FUNDER", "").strip()
    if not funder.startswith("0x"):
        return []
    out = []
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(
                "https://data-api.polymarket.com/trades",
                params={"user": funder, "limit": str(limit)},
                timeout=aiohttp.ClientTimeout(total=8),
            ) as resp:
                if resp.status != 200:
                    return _pm_trades_cache["data"] or []
                raw = await resp.json()
        for t in (raw or []):
            slug = t.get("slug") or t.get("eventSlug") or ""
            if "btc-updown-5m-" not in slug and "btc-updown-5m-" not in (t.get("title") or "").lower():
                continue
            out.append({
                "ts":      t.get("timestamp") or t.get("ts") or 0,
                "hash":    t.get("transactionHash") or t.get("hash"),
                "slug":    slug,
                "outcome": t.get("outcome"),
                "side":    (t.get("side") or "").upper(),
                "price":   float(t.get("price") or 0),
                "size":    float(t.get("size") or 0),
                "usd":     float(t.get("price") or 0) * float(t.get("size") or 0),
            })
        out.sort(key=lambda x: x["ts"], reverse=True)
    except Exception as e:
        return _pm_trades_cache["data"] or []
    _pm_trades_cache["data"] = out
    _pm_trades_cache["updated_at"] = _time.time()
    return out


def _session_outcome(slug: str):
    """Read session file for final BTC open/close/outcome. Returns dict or None."""
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.path.join(base, "data", "sessions", f"{slug}.json")
    if not os.path.exists(path):
        return None
    try:
        with open(path) as f:
            sf = json.load(f)
    except Exception:
        return None
    return {
        "btc_open":  sf.get("btc_open"),
        "btc_close": sf.get("btc_close"),
        "outcome":   sf.get("outcome"),
        "ts_end":    sf.get("ts_end"),
    }


def _aggregate_pm_trades(trades):
    """Group PM trades into round-trips: one row per (slug × outcome).
    Classifies each as closed (buy+sell matched), resolved (session ended, payout known),
    open (session live, holding), or orphan (session ended but no resolution info)."""
    import time as _time
    groups = {}
    for t in trades:
        key = (t["slug"], t["outcome"])
        groups.setdefault(key, []).append(t)

    rows = []
    now = _time.time()
    for (slug, outcome), lst in groups.items():
        lst.sort(key=lambda x: x.get("ts") or 0)
        buys  = [x for x in lst if x["side"] == "BUY"]
        sells = [x for x in lst if x["side"] == "SELL"]
        buy_sz  = sum(b["size"] for b in buys)
        buy_usd = sum(b["usd"]  for b in buys)
        sell_sz  = sum(s["size"] for s in sells)
        sell_usd = sum(s["usd"]  for s in sells)
        net_qty = buy_sz - sell_sz
        avg_buy  = (buy_usd  / buy_sz)  if buy_sz  > 0 else None
        avg_sell = (sell_usd / sell_sz) if sell_sz > 0 else None

        # session timing from slug (btc-updown-5m-<ts_start>)
        try:
            ts_start = int(slug.split("-")[-1])
        except Exception:
            ts_start = 0
        ts_end = ts_start + 300
        session_ended = now > ts_end + 30

        sess = _session_outcome(slug) if session_ended else None
        winner   = sess.get("outcome") if sess else None
        btc_open  = sess.get("btc_open")  if sess else None
        btc_close = sess.get("btc_close") if sess else None

        status, pnl, pnl_pct, note = "open", None, None, ""
        if net_qty < 0.01 and sell_sz > 0:
            status = "closed"
            pnl = sell_usd - buy_usd
            pnl_pct = (pnl / buy_usd) if buy_usd > 0 else None
            note = f"buy {avg_buy:.3f} → sell {avg_sell:.3f}" if avg_buy and avg_sell else ""
        elif session_ended and net_qty > 0.01 and winner:
            status = "won" if winner == outcome else "lost"
            payout = net_qty * (1.0 if winner == outcome else 0.0)
            pnl = (sell_usd + payout) - buy_usd
            pnl_pct = (pnl / buy_usd) if buy_usd > 0 else None
            note = f"{outcome} {'✓' if winner==outcome else '✗'} · BTC {btc_open}→{btc_close}" if btc_open and btc_close else ""
        elif session_ended and net_qty > 0.01 and not winner:
            status = "orphan"
            note = "сессия закончилась, исход не найден"
        else:
            status = "open"
            note = f"держим {net_qty:.2f} shares @ ${avg_buy:.3f}" if avg_buy else ""

        rows.append({
            "slug": slug,
            "outcome": outcome,
            "ts_start": ts_start,
            "ts_end":   ts_end,
            "first_ts": lst[0].get("ts") or 0,
            "last_ts":  lst[-1].get("ts") or 0,
            "n_buys":  len(buys),
            "n_sells": len(sells),
            "buy_size":  round(buy_sz, 3),
            "sell_size": round(sell_sz, 3),
            "net_qty":   round(net_qty, 3),
            "avg_buy":  round(avg_buy, 4)  if avg_buy  is not None else None,
            "avg_sell": round(avg_sell, 4) if avg_sell is not None else None,
            "buy_usd":  round(buy_usd, 3),
            "sell_usd": round(sell_usd, 3),
            "status": status,
            "winner": winner,
            "btc_open": btc_open,
            "btc_close": btc_close,
            "pnl":     round(pnl, 3) if pnl is not None else None,
            "pnl_pct": round(pnl_pct, 4) if pnl_pct is not None else None,
            "note": note,
        })
    rows.sort(key=lambda x: x["last_ts"], reverse=True)
    return rows


async def api_scalper_live_state(request):
    state = {}
    if os.path.exists(SCALPL_STATE_FILE):
        try:
            with open(SCALPL_STATE_FILE) as f: state = json.load(f)
        except Exception: pass
    config = asdict_safe(ScalperLiveConfig.load())
    pm_trades = await _fetch_pm_trades_btc5m()
    round_trips = _aggregate_pm_trades(pm_trades)
    # Lifetime rollup across resolved/closed trips
    finalized = [r for r in round_trips if r["pnl"] is not None]
    wins   = sum(1 for r in finalized if r["pnl"] > 0)
    losses = sum(1 for r in finalized if r["pnl"] <= 0)
    total_pnl = round(sum(r["pnl"] for r in finalized), 3)
    summary = {
        "finalized": len(finalized),
        "wins": wins,
        "losses": losses,
        "total_pnl": total_pnl,
        "win_rate": round(wins / len(finalized), 3) if finalized else None,
        "open": sum(1 for r in round_trips if r["status"] == "open"),
        "orphan": sum(1 for r in round_trips if r["status"] == "orphan"),
    }
    return web.json_response({
        "state": state,
        "config": config,
        "pm_trades": pm_trades,
        "round_trips": round_trips,
        "pm_summary": summary,
        "recent_trades": [],
    })

async def api_scalper_live_config_update(request):
    data = await request.json()
    config = ScalperLiveConfig.load()
    for k, v in data.items():
        if k in ScalperLiveConfig.__dataclass_fields__:
            ft = ScalperLiveConfig.__dataclass_fields__[k].type
            try:
                if ft == bool: v = bool(v)
                elif ft == int: v = int(v)
                elif ft == float: v = float(v)
                elif ft == str: v = str(v)
                setattr(config, k, v)
            except: pass
    config.save()
    return web.json_response({"ok": True})

async def api_scalper_live_toggle(request):
    c = ScalperLiveConfig.load(); c.enabled = not c.enabled; c.save()
    return web.json_response({"enabled": c.enabled})

async def api_scalper_live_to_live(request):
    c = ScalperLiveConfig.load(); c.paper_mode = False; c.save()
    return web.json_response({"ok":True})

async def api_scalper_live_to_paper(request):
    c = ScalperLiveConfig.load(); c.paper_mode = True; c.save()
    return web.json_response({"ok":True})


# ===== SCALPER LIVE ETH API (clone for ETH 5m market) =====
async def api_scalper_live_eth_state(request):
    state = {}
    if os.path.exists(SCALPL_ETH_STATE_FILE):
        try:
            with open(SCALPL_ETH_STATE_FILE) as f: state = json.load(f)
        except Exception: pass
    config = asdict_safe(ScalperLiveEthConfig.load())
    trades = []
    if os.path.exists(SCALPL_ETH_TRADES_FILE):
        try:
            with open(SCALPL_ETH_TRADES_FILE) as f: trades = json.load(f)
        except Exception: pass
    return web.json_response({"state": state, "config": config, "recent_trades": trades[-100:][::-1]})

async def api_scalper_live_eth_config_update(request):
    data = await request.json()
    config = ScalperLiveEthConfig.load()
    for k, v in data.items():
        if k in ScalperLiveEthConfig.__dataclass_fields__:
            ft = ScalperLiveEthConfig.__dataclass_fields__[k].type
            try:
                if ft == bool: v = bool(v)
                elif ft == int: v = int(v)
                elif ft == float: v = float(v)
                elif ft == str: v = str(v)
                setattr(config, k, v)
            except: pass
    config.save()
    return web.json_response({"ok": True})

async def api_scalper_live_eth_toggle(request):
    c = ScalperLiveEthConfig.load(); c.enabled = not c.enabled; c.save()
    return web.json_response({"enabled": c.enabled})

async def api_scalper_live_eth_to_live(request):
    d = await request.json()
    if d.get("password","") != os.getenv("BOT_LIVE_PASSWORD","unlockbot"):
        return web.json_response({"ok":False,"error":"wrong password"}, status=401)
    c = ScalperLiveEthConfig.load(); c.paper_mode = False; c.save()
    return web.json_response({"ok":True})

async def api_scalper_live_eth_to_paper(request):
    c = ScalperLiveEthConfig.load(); c.paper_mode = True; c.save()
    return web.json_response({"ok":True})


def create_app():
    app = web.Application()
    app.router.add_get("/", index)
    app.router.add_static("/static", os.path.join(DASHBOARD_DIR, "static"))

    # API routes
    app.router.add_get("/api/summary", api_summary)
    app.router.add_get("/api/collector-stats", api_collector_stats)
    app.router.add_get("/api/sessions", api_sessions)
    app.router.add_get("/api/sessions/{slug}", api_session_detail)
    app.router.add_get("/api/sniper/accuracy", api_sniper_accuracy)
    app.router.add_get("/api/sniper/price", api_sniper_price)
    app.router.add_get("/api/sniper/ev", api_sniper_ev)
    app.router.add_get("/api/sniper/deep", api_sniper_deep)
    app.router.add_get("/api/sniper/spread", api_sniper_spread)
    app.router.add_get("/api/sniper/reversal", api_sniper_reversal)
    app.router.add_get("/api/compare", api_compare)
    app.router.add_get("/api/strategies", api_strategies)
    app.router.add_post("/api/strategies/refresh", api_strategies_refresh)
    app.router.add_get("/api/sniper/scatter", api_scatter)
    app.router.add_get("/api/sniper/heatmap", api_heatmap)
    app.router.add_post("/api/backtest", api_backtest)
    app.router.add_get("/api/grid-search", api_grid_search)
    app.router.add_get("/api/latency", api_latency)
    app.router.add_get("/api/network/status", api_network_status)
    app.router.add_get("/api/home/summary", api_home_summary)
    app.router.add_get("/api/latency/history", api_latency_history)
    app.router.add_get("/api/fee-calc", api_fee_calc)
    app.router.add_get("/api/dryrun", api_dryrun_trades)

    # Bot API
    app.router.add_get("/api/bot/state", api_bot_state)
    app.router.add_get("/api/bot/config", api_bot_config_get)
    app.router.add_post("/api/bot/config", api_bot_config_update)
    app.router.add_post("/api/bot/toggle", api_bot_toggle)
    app.router.add_post("/api/bot/live", api_bot_live_mode)
    app.router.add_post("/api/bot/paper", api_bot_paper_mode)

    # Joystick API
    app.router.add_get("/api/joystick/state", api_joystick_state)
    app.router.add_get("/api/joystick/config", api_joystick_config_get)
    app.router.add_post("/api/joystick/config", api_joystick_config_update)
    app.router.add_post("/api/joystick/toggle", api_joystick_toggle)
    app.router.add_post("/api/joystick/live", api_joystick_live)
    app.router.add_post("/api/joystick/paper", api_joystick_paper)

    # Polymarket portfolio
    app.router.add_get("/api/portfolio", api_portfolio)

    # Joystick LIVE (1:1 clone for real trading)
    app.router.add_get("/api/joystick_live/state", api_joy_live_state)
    app.router.add_get("/api/joystick_live/config", api_joy_live_config_get)
    app.router.add_post("/api/joystick_live/config", api_joy_live_config_update)
    app.router.add_post("/api/joystick_live/toggle", api_joy_live_toggle)
    app.router.add_post("/api/joystick_live/live", api_joy_live_to_live)
    app.router.add_post("/api/joystick_live/paper", api_joy_live_to_paper)

    # Scalper API

    # Scalper LIVE
    app.router.add_get("/api/scalper_live/state", api_scalper_live_state)
    app.router.add_post("/api/scalper_live/config", api_scalper_live_config_update)
    app.router.add_post("/api/scalper_live/toggle", api_scalper_live_toggle)
    app.router.add_post("/api/scalper_live/live", api_scalper_live_to_live)
    app.router.add_post("/api/scalper_live/paper", api_scalper_live_to_paper)

    # Scalper LIVE ETH
    app.router.add_get("/api/scalper_live_eth/state", api_scalper_live_eth_state)
    app.router.add_post("/api/scalper_live_eth/config", api_scalper_live_eth_config_update)
    app.router.add_post("/api/scalper_live_eth/toggle", api_scalper_live_eth_toggle)
    app.router.add_post("/api/scalper_live_eth/live", api_scalper_live_eth_to_live)
    app.router.add_post("/api/scalper_live_eth/paper", api_scalper_live_eth_to_paper)

    # Scalper 15M
    app.router.add_get("/api/scalper_15m/state", api_scalper_15m_state)
    app.router.add_post("/api/scalper_15m/config", api_scalper_15m_config_update)
    app.router.add_post("/api/scalper_15m/toggle", api_scalper_15m_toggle)
    app.router.add_post("/api/scalper_15m/live", api_scalper_15m_to_live)
    app.router.add_post("/api/scalper_15m/paper", api_scalper_15m_to_paper)
    app.router.add_post("/api/scalper_15m/cancel_pending", api_scalper_15m_cancel_pending)
    app.router.add_post("/api/scalper_15m/force_close", api_scalper_15m_force_close)
    app.router.add_post("/api/scalper_15m/reset_session", api_scalper_15m_reset_session)

    # Prophet BTC M5 (new predictor + trader bot)
    attach_prophet_routes(app)

    # Sniper M5 — late-window bot
    attach_sniper_m5_routes(app)

    return app


async def _hourly_strategy_refresh(app):
    """Background task: recompute strategies every hour."""
    await asyncio.sleep(3)
    # Initial compute in thread (non-blocking)
    t = threading.Thread(target=_bg_compute, daemon=True)
    t.start()
    t.join(timeout=30)
    r = _strategy_cache.get("result")
    print(f"Strategy engine: initial compute done ({r['total_tested'] if r else 0} strategies)")
    while True:
        await asyncio.sleep(3600)
        if not _strategy_cache["computing"]:
            threading.Thread(target=_bg_compute, daemon=True).start()
            print("Strategy engine: hourly refresh triggered")


if __name__ == "__main__":
    host = os.getenv("DASHBOARD_HOST", "127.0.0.1")
    port = int(os.getenv("DASHBOARD_PORT", 8050))
    app = create_app()

    async def on_startup(app):
        asyncio.ensure_future(_hourly_strategy_refresh(app))

    app.on_startup.append(on_startup)
    print(f"Sniper Dashboard starting on {host}:{port}")
    web.run_app(app, host=host, port=port)
