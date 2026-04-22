"""Calculate reversal probability statistics from session data."""

import json
import os
import glob


def load_sessions(data_dir):
    """Load all completed session JSON files."""
    pattern = os.path.join(data_dir, "*.json")
    sessions = []
    for path in glob.glob(pattern):
        with open(path) as f:
            s = json.load(f)
            if s.get("outcome") and s.get("ticks"):
                sessions.append(s)
    return sessions


def reversal_probability(sessions, t_offsets=None):
    """Calculate P(reversal) at each T-offset.

    Reversal = sign of BTC delta at T-offset differs from final outcome.
    """
    if t_offsets is None:
        t_offsets = [5, 10, 15, 20, 30, 45, 60, 90, 120]

    results = {}
    for t_off in t_offsets:
        total = 0
        reversals = 0
        for s in sessions:
            ticks = s["ticks"]
            duration = s["ts_end"] - s["ts_start"]
            idx = duration - t_off
            if idx < 0 or idx >= len(ticks):
                continue
            tick = ticks[idx]
            delta = tick.get("btc_delta_pct", 0)
            if delta == 0:
                continue
            predicted = "Up" if delta > 0 else "Down"
            outcome = s["outcome"]
            total += 1
            if predicted != outcome:
                reversals += 1
        results[t_off] = {
            "total": total,
            "reversals": reversals,
            "p_reversal": reversals / total if total > 0 else None,
        }
    return results


def accuracy_by_delta(sessions, t_offsets=None, delta_thresholds=None):
    """Calculate accuracy at each T-offset filtered by minimum delta."""
    if t_offsets is None:
        t_offsets = [5, 10, 15, 20, 30, 45, 60, 90, 120]
    if delta_thresholds is None:
        delta_thresholds = [0.0, 0.01, 0.02, 0.05, 0.10]

    results = {}
    for thresh in delta_thresholds:
        results[thresh] = {}
        for t_off in t_offsets:
            total = 0
            correct = 0
            for s in sessions:
                ticks = s["ticks"]
                duration = s["ts_end"] - s["ts_start"]
                idx = duration - t_off
                if idx < 0 or idx >= len(ticks):
                    continue
                tick = ticks[idx]
                delta = tick.get("btc_delta_pct", 0)
                if abs(delta) < thresh:
                    continue
                predicted = "Up" if delta > 0 else "Down"
                total += 1
                if predicted == s["outcome"]:
                    correct += 1
            results[thresh][t_off] = {
                "total": total,
                "correct": correct,
                "accuracy": correct / total if total > 0 else None,
            }
    return results
