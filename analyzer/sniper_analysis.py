"""Core sniper analysis: depth vs accuracy, price, EV calculations."""

import json
import os
import glob
import statistics
from analyzer.fee_calculator import ev_taker, ev_maker, taker_fee


def load_sessions(data_dir, market_type=None):
    """Load completed sessions, optionally filtered by type."""
    pattern = os.path.join(data_dir, "*.json")
    sessions = []
    for path in sorted(glob.glob(pattern)):
        with open(path) as f:
            s = json.load(f)
            if not s.get("outcome") or not s.get("ticks"):
                continue
            if market_type and s.get("market_type") != market_type:
                continue
            sessions.append(s)
    return sessions


T_OFFSETS = [5, 7, 10, 15, 20, 30, 45, 60, 90, 120, 150, 180, 210]
DELTA_THRESHOLDS = [0.0, 0.01, 0.05, 0.10]


def depth_vs_accuracy(sessions, t_offsets=None, delta_thresholds=None):
    """Graph 2A: for each T-offset, % of times delta direction matched outcome."""
    t_offsets = t_offsets or T_OFFSETS
    delta_thresholds = delta_thresholds or DELTA_THRESHOLDS

    results = {}
    for thresh in delta_thresholds:
        results[str(thresh)] = {}
        for t_off in t_offsets:
            total = 0
            correct = 0
            for s in sessions:
                duration = s["ts_end"] - s["ts_start"]
                idx = duration - t_off
                if idx < 0 or idx >= len(s["ticks"]):
                    continue
                delta = s["ticks"][idx].get("btc_delta_pct", 0)
                if abs(delta) < thresh:
                    continue
                predicted = "Up" if delta > 0 else "Down"
                total += 1
                if predicted == s["outcome"]:
                    correct += 1
            results[str(thresh)][t_off] = {
                "accuracy": correct / total if total > 0 else None,
                "n": total,
            }
    return results


def depth_vs_token_price(sessions, t_offsets=None):
    """Graph 2B: average winning token price at each T-offset."""
    t_offsets = t_offsets or T_OFFSETS
    results = {}

    for t_off in t_offsets:
        prices = []
        for s in sessions:
            duration = s["ts_end"] - s["ts_start"]
            idx = duration - t_off
            if idx < 0 or idx >= len(s["ticks"]):
                continue
            tick = s["ticks"][idx]
            outcome = s["outcome"]
            # Winning token price
            if outcome == "Up":
                p = tick.get("up_mid") or tick.get("up_ask")
            else:
                p = tick.get("down_mid") or tick.get("down_ask")
            if p and 0 < p < 1:
                prices.append(p)

        if prices:
            prices.sort()
            n = len(prices)
            results[t_off] = {
                "median": statistics.median(prices),
                "mean": statistics.mean(prices),
                "p10": prices[int(n * 0.1)] if n >= 10 else prices[0],
                "p25": prices[int(n * 0.25)] if n >= 4 else prices[0],
                "p75": prices[int(n * 0.75)] if n >= 4 else prices[-1],
                "p90": prices[int(n * 0.9)] if n >= 10 else prices[-1],
                "n": n,
            }
        else:
            results[t_off] = None

    return results


def depth_vs_ev(sessions, t_offsets=None):
    """Graph 2C: expected profit per share at each T-offset (taker vs maker)."""
    t_offsets = t_offsets or T_OFFSETS
    acc_data = depth_vs_accuracy(sessions, t_offsets, [0.0])
    price_data = depth_vs_token_price(sessions, t_offsets)

    results = {}
    for t_off in t_offsets:
        acc = acc_data["0.0"].get(t_off, {}).get("accuracy")
        price_info = price_data.get(t_off)
        if acc is None or price_info is None:
            results[t_off] = None
            continue
        mid_price = price_info["median"]
        results[t_off] = {
            "ev_taker": round(ev_taker(acc, mid_price) * 100, 2),  # cents per share
            "ev_maker": round(ev_maker(acc, mid_price) * 100, 2),
            "accuracy": round(acc * 100, 1),
            "median_price": round(mid_price, 4),
        }
    return results


def scatter_delta_vs_price(sessions, last_seconds=120):
    """Graph 2D: scatter data for BTC delta vs token price in final minutes."""
    points = []
    for s in sessions:
        duration = s["ts_end"] - s["ts_start"]
        start_idx = max(0, duration - last_seconds)
        for tick in s["ticks"][start_idx:]:
            t_left = duration - tick["t"]
            delta = tick.get("btc_delta_pct", 0)
            up_mid = tick.get("up_mid")
            if up_mid and 0 < up_mid < 1:
                points.append({
                    "delta": delta,
                    "up_price": up_mid,
                    "t_left": t_left,
                    "outcome": s["outcome"],
                })
    return points


def heatmap_delta_time_accuracy(sessions):
    """Graph 2E: heatmap of accuracy by delta bucket and time bucket."""
    delta_buckets = [-0.20, -0.10, -0.05, 0.0, 0.05, 0.10, 0.20]
    t_buckets = [5, 10, 15, 30, 60, 90, 120]

    cells = {}
    for t_off in t_buckets:
        for i in range(len(delta_buckets) - 1):
            lo = delta_buckets[i]
            hi = delta_buckets[i + 1]
            total = 0
            correct = 0
            for s in sessions:
                duration = s["ts_end"] - s["ts_start"]
                idx = duration - t_off
                if idx < 0 or idx >= len(s["ticks"]):
                    continue
                delta = s["ticks"][idx].get("btc_delta_pct", 0)
                if lo <= delta < hi:
                    predicted = "Up" if delta > 0 else "Down"
                    total += 1
                    if predicted == s["outcome"]:
                        correct += 1
            key = f"{lo:.2f}_{hi:.2f}_T{t_off}"
            cells[key] = {
                "accuracy": correct / total if total > 0 else None,
                "n": total,
            }
    return {"delta_buckets": delta_buckets, "t_buckets": t_buckets, "cells": cells}


def summary_stats(sessions):
    """Overall summary statistics."""
    if not sessions:
        return {"total": 0}
    outcomes = [s["outcome"] for s in sessions]
    return {
        "total": len(sessions),
        "up_count": outcomes.count("Up"),
        "down_count": outcomes.count("Down"),
        "up_pct": round(outcomes.count("Up") / len(sessions) * 100, 1),
        "market_types": list(set(s.get("market_type", "?") for s in sessions)),
    }
