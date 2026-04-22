"""Prophet calibration — Brier score, reliability diagram, auto-tune recommender.

Reads `data/sessions/<slug>.json` for resolved sessions and
`data/prophet_predictions/<slug>.jsonl` for the per-second prediction trail the
bot wrote during each session. Produces:

  - per-session Brier score
  - aggregate Brier over the last N sessions
  - 10-bin reliability diagram (predicted prob vs empirical frequency)
  - grid-search tuning recommendation over feature weights (if predictions
    include per-feature contributions — which they do)

Everything is pure-Python, no sklearn/numpy. Designed to run in < 500ms for
N=50 sessions so it can be called ad-hoc from the dashboard.
"""

from __future__ import annotations

import glob
import json
import math
import os
from dataclasses import dataclass
from typing import Dict, Iterable, List, Optional, Tuple


# -----------------------------------------------------------------------------
# IO helpers
# -----------------------------------------------------------------------------

def _load_session(path: str) -> Optional[dict]:
    try:
        with open(path, "r") as f:
            return json.load(f)
    except Exception:
        return None


def _load_predictions(path: str) -> List[dict]:
    out: List[dict] = []
    if not os.path.exists(path):
        return out
    try:
        with open(path, "r") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    out.append(json.loads(line))
                except ValueError:
                    continue
    except Exception:
        return []
    return out


def _resolved_outcome(session: dict) -> Optional[int]:
    """Return 1 for Up-win, 0 for Down-win, None if not resolved."""
    out = session.get("outcome")
    if out in ("up", "Up", "UP", 1, "1", True):
        return 1
    if out in ("down", "Down", "DOWN", 0, "0", False):
        return 0
    btc_open = session.get("btc_open")
    btc_close = session.get("btc_close")
    if btc_open and btc_close:
        try:
            return 1 if float(btc_close) > float(btc_open) else 0
        except (TypeError, ValueError):
            return None
    return None


# -----------------------------------------------------------------------------
# Metrics
# -----------------------------------------------------------------------------

def brier_score(preds: Iterable[float], outcomes: Iterable[int]) -> float:
    """Mean squared error between probability and 0/1 outcome."""
    total = 0.0
    n = 0
    for p, y in zip(preds, outcomes):
        total += (p - y) ** 2
        n += 1
    return total / n if n else float("nan")


def reliability_bins(
    preds: Iterable[float],
    outcomes: Iterable[int],
    n_bins: int = 10,
) -> List[Dict[str, float]]:
    """Equal-width bins in [0,1]. Returns list of {lo, hi, n, avg_pred, emp_freq}."""
    buckets: List[Tuple[float, float, int]] = [(0.0, 0.0, 0)] * n_bins  # (sum_p, sum_y, n)
    edges = [i / n_bins for i in range(n_bins + 1)]
    mutable = [list(b) for b in buckets]
    for p, y in zip(preds, outcomes):
        idx = min(n_bins - 1, int(p * n_bins))
        mutable[idx][0] += p
        mutable[idx][1] += y
        mutable[idx][2] += 1
    out = []
    for i, (sp, sy, n) in enumerate(mutable):
        out.append({
            "lo": round(edges[i], 3),
            "hi": round(edges[i + 1], 3),
            "n": n,
            "avg_pred": round(sp / n, 4) if n else None,
            "emp_freq": round(sy / n, 4) if n else None,
        })
    return out


# -----------------------------------------------------------------------------
# Session-level evaluation
# -----------------------------------------------------------------------------

@dataclass
class SessionEval:
    slug: str
    outcome: int
    n_predictions: int
    brier_overall: float
    brier_last_60s: Optional[float]
    brier_mid_window: Optional[float]  # 60–180s window
    final_p_up: Optional[float]


def evaluate_session(session: dict, predictions: List[dict]) -> Optional[SessionEval]:
    outcome = _resolved_outcome(session)
    if outcome is None or not predictions:
        return None
    ts_end = session.get("ts_end")
    ts_start = session.get("ts_start")
    if not ts_end or not ts_start:
        return None

    preds_all: List[float] = []
    preds_last: List[float] = []
    preds_mid: List[float] = []
    outcomes_all: List[int] = []
    final_p = None
    for rec in predictions:
        p = rec.get("p_up")
        ts = rec.get("ts")
        if p is None:
            continue
        try:
            p = float(p)
            ts = float(ts) if ts is not None else None
        except (TypeError, ValueError):
            continue
        preds_all.append(p)
        outcomes_all.append(outcome)
        final_p = p
        if ts is not None:
            time_left = ts_end - ts
            elapsed = ts - ts_start
            if 0 <= time_left <= 60:
                preds_last.append(p)
            if 60 <= elapsed <= 180:
                preds_mid.append(p)

    return SessionEval(
        slug=str(session.get("slug", "")),
        outcome=outcome,
        n_predictions=len(preds_all),
        brier_overall=brier_score(preds_all, outcomes_all),
        brier_last_60s=brier_score(preds_last, [outcome] * len(preds_last)) if preds_last else None,
        brier_mid_window=brier_score(preds_mid, [outcome] * len(preds_mid)) if preds_mid else None,
        final_p_up=final_p,
    )


# -----------------------------------------------------------------------------
# Aggregate & tuning
# -----------------------------------------------------------------------------

def collect_evaluations(
    sessions_dir: str,
    predictions_dir: str,
    slug_filter: Optional[str] = None,
    limit: int = 50,
) -> List[SessionEval]:
    paths = sorted(
        glob.glob(os.path.join(sessions_dir, "*.json")),
        key=os.path.getmtime,
        reverse=True,
    )
    evals: List[SessionEval] = []
    for p in paths:
        session = _load_session(p)
        if not session:
            continue
        slug = session.get("slug") or os.path.splitext(os.path.basename(p))[0]
        if slug_filter and slug_filter not in slug:
            continue
        pred_path = os.path.join(predictions_dir, f"{slug}.jsonl")
        preds = _load_predictions(pred_path)
        if not preds:
            continue
        ev = evaluate_session(session, preds)
        if ev:
            evals.append(ev)
        if len(evals) >= limit:
            break
    return evals


def replay_with_weights(
    predictions: List[dict],
    weights: Dict[str, float],
    toggles: Dict[str, bool],
) -> List[float]:
    """Given the persisted feature contributions and base p, recompute p_up under
    an alternative weight set. Assumes predictions entries contain 'p_base',
    'alpha', and 'features' (raw normalized values).
    """
    out: List[float] = []
    for rec in predictions:
        p_base = rec.get("p_base")
        alpha = rec.get("alpha", 1.0)
        feats = rec.get("features") or {}
        if p_base is None:
            continue
        try:
            p_base = float(p_base)
            alpha = float(alpha)
        except (TypeError, ValueError):
            continue
        p_base = min(max(p_base, 1e-6), 1 - 1e-6)
        logit_base = math.log(p_base / (1 - p_base))
        total_adj = 0.0
        for name, raw in feats.items():
            if not toggles.get(name, False):
                continue
            w = float(weights.get(name, 0.0))
            try:
                total_adj += w * float(raw) * alpha
            except (TypeError, ValueError):
                continue
        z = logit_base + total_adj
        if z >= 0:
            p = 1.0 / (1.0 + math.exp(-z))
        else:
            e = math.exp(z)
            p = e / (1.0 + e)
        out.append(p)
    return out


def grid_search_weights(
    sessions_dir: str,
    predictions_dir: str,
    feature_names: List[str],
    weight_grid: Optional[List[float]] = None,
    limit: int = 30,
) -> Dict[str, object]:
    """Simple coordinate-wise grid search minimizing aggregate Brier.

    Naive but good enough for 5 features × 5 grid points × 30 sessions.
    """
    if weight_grid is None:
        weight_grid = [0.0, 0.25, 0.5, 0.75, 1.0, 1.25]

    paths = sorted(
        glob.glob(os.path.join(sessions_dir, "*.json")),
        key=os.path.getmtime,
        reverse=True,
    )[:limit]

    dataset: List[Tuple[List[dict], int]] = []
    for p in paths:
        session = _load_session(p)
        if not session:
            continue
        slug = session.get("slug") or os.path.splitext(os.path.basename(p))[0]
        outcome = _resolved_outcome(session)
        if outcome is None:
            continue
        preds = _load_predictions(os.path.join(predictions_dir, f"{slug}.jsonl"))
        if preds:
            dataset.append((preds, outcome))

    if not dataset:
        return {"ok": False, "reason": "no data"}

    # Start weights at 0.5 for all features, toggles all on.
    best_weights = {name: 0.5 for name in feature_names}
    toggles = {name: True for name in feature_names}

    def aggregate_brier(weights: Dict[str, float]) -> float:
        total = 0.0
        n = 0
        for preds, outcome in dataset:
            replayed = replay_with_weights(preds, weights, toggles)
            for p in replayed:
                total += (p - outcome) ** 2
                n += 1
        return total / n if n else float("nan")

    best_brier = aggregate_brier(best_weights)
    # Coordinate descent: one pass over each feature
    for name in feature_names:
        best_w_for_feat = best_weights[name]
        for w in weight_grid:
            trial = dict(best_weights)
            trial[name] = w
            b = aggregate_brier(trial)
            if b < best_brier:
                best_brier = b
                best_w_for_feat = w
        best_weights[name] = best_w_for_feat

    # Baseline: all weights = 0 (pure GBM)
    baseline_brier = aggregate_brier({name: 0.0 for name in feature_names})

    return {
        "ok": True,
        "n_sessions": len(dataset),
        "baseline_brier": round(baseline_brier, 5),
        "tuned_brier": round(best_brier, 5),
        "improvement_pct": round(100.0 * (baseline_brier - best_brier) / baseline_brier, 2)
        if baseline_brier else 0.0,
        "recommended_weights": {k: round(v, 3) for k, v in best_weights.items()},
    }


# -----------------------------------------------------------------------------
# Dashboard-facing summary
# -----------------------------------------------------------------------------

def summary_report(
    sessions_dir: str = "data/sessions",
    predictions_dir: str = "data/prophet_predictions",
    slug_filter: str = "btc-updown-5m-",
    limit: int = 50,
    feature_names: Optional[List[str]] = None,
) -> dict:
    evals = collect_evaluations(sessions_dir, predictions_dir, slug_filter, limit)
    if not evals:
        return {
            "ok": False,
            "reason": "no resolved sessions with predictions yet",
            "n_sessions": 0,
        }

    all_preds: List[float] = []
    all_outcomes: List[int] = []
    for ev in evals:
        pred_path = os.path.join(predictions_dir, f"{ev.slug}.jsonl")
        for rec in _load_predictions(pred_path):
            p = rec.get("p_up")
            if p is None:
                continue
            try:
                all_preds.append(float(p))
                all_outcomes.append(ev.outcome)
            except (TypeError, ValueError):
                continue

    aggregate = brier_score(all_preds, all_outcomes)
    bins = reliability_bins(all_preds, all_outcomes, n_bins=10)

    tuning = None
    if feature_names:
        try:
            tuning = grid_search_weights(
                sessions_dir, predictions_dir, feature_names, limit=min(limit, 30)
            )
        except Exception as e:
            tuning = {"ok": False, "reason": f"grid search failed: {e}"}

    return {
        "ok": True,
        "n_sessions": len(evals),
        "brier_aggregate": round(aggregate, 5),
        "brier_target": 0.22,  # naive baseline ≈ 0.25; improvement target
        "reliability": bins,
        "per_session": [
            {
                "slug": ev.slug,
                "outcome": "up" if ev.outcome == 1 else "down",
                "n_preds": ev.n_predictions,
                "brier": round(ev.brier_overall, 4),
                "brier_last_60s": round(ev.brier_last_60s, 4) if ev.brier_last_60s is not None else None,
                "final_p_up": round(ev.final_p_up, 4) if ev.final_p_up is not None else None,
            }
            for ev in evals
        ],
        "tuning": tuning,
    }
