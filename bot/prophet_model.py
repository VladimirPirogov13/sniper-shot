"""Prophet BTC M5 — prediction model.

Blends a GBM-barrier baseline with a configurable set of microstructure
adjustments in logit space. Every adjustment is independently toggleable
and weighted, so the dashboard can run ablations on demand.

Inputs are simple plain-Python numbers; no numpy dependency for footprint.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, Optional


SQRT_2 = math.sqrt(2.0)


def _norm_cdf(x: float) -> float:
    """Standard normal CDF via erf (stdlib only)."""
    return 0.5 * (1.0 + math.erf(x / SQRT_2))


def _clip(x: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, x))


def _logit(p: float) -> float:
    p = _clip(p, 1e-6, 1.0 - 1e-6)
    return math.log(p / (1.0 - p))


def _sigmoid(z: float) -> float:
    # Numerically stable
    if z >= 0:
        e = math.exp(-z)
        return 1.0 / (1.0 + e)
    e = math.exp(z)
    return e / (1.0 + e)


# -----------------------------------------------------------------------------
# GBM barrier baseline
# -----------------------------------------------------------------------------

def gbm_p_up(
    btc_now: float,
    btc_open: float,
    sigma_annual: float,
    time_left_sec: float,
    session_len_sec: int = 300,
) -> float:
    """Probability that log-return over the remaining window ends > 0.

    For a 5-minute BTC binary "Up" opton with strike = session_open, this is
    P(BTC_close > session_open). Uses Black-Scholes-ish closed form assuming
    GBM with zero drift on the remaining window.
    """
    if btc_now is None or btc_open is None or btc_open <= 0 or btc_now <= 0:
        return 0.5
    if time_left_sec <= 0:
        return 1.0 if btc_now > btc_open else 0.0 if btc_now < btc_open else 0.5

    # Convert annualized sigma to the remaining-window sigma (seconds-based, 24/7 crypto)
    year_sec = 365 * 24 * 3600
    sigma_window = max(1e-6, sigma_annual) * math.sqrt(time_left_sec / year_sec)

    # Log-distance from current price to strike (session_open)
    log_ratio = math.log(btc_now / btc_open)
    # Under zero-drift GBM, log(S_T / S_0) ~ N(-0.5*sigma^2, sigma^2); we want
    # P(S_T > K) where K = btc_open. log(S_T / S_0) > log(K / S_0) = -log_ratio
    # Using risk-neutral-ish drift-free approximation (negligible for 5min).
    z = (log_ratio - (-0.5 * sigma_window * sigma_window)) / sigma_window
    return _clip(_norm_cdf(z), 0.001, 0.999)


# -----------------------------------------------------------------------------
# Feature helpers (normalized to [-1, +1], where +1 pushes toward Up)
# -----------------------------------------------------------------------------

def feat_btc_imbalance(bid_depth: float, ask_depth: float) -> float:
    """(bid - ask) / (bid + ask) — positive = buy pressure."""
    if not bid_depth or not ask_depth:
        return 0.0
    total = bid_depth + ask_depth
    if total <= 0:
        return 0.0
    return _clip((bid_depth - ask_depth) / total, -1.0, 1.0)


def feat_cvd_normalized(cvd_5s: float, ref_volume_60s: float) -> float:
    """5s signed volume normalized by recent volume.

    +1 = strong buy imbalance recently, -1 = strong sell.
    """
    if not ref_volume_60s or ref_volume_60s <= 0:
        return 0.0
    # Annualize 5s to per-second rate vs 60s rate
    rate_5s = cvd_5s / 5.0
    rate_60s = ref_volume_60s / 60.0
    if rate_60s <= 0:
        return 0.0
    return _clip(rate_5s / (rate_60s + 1e-9), -1.0, 1.0)


def feat_funding_rate(funding_8h: float, cap: float = 0.0005) -> float:
    """Funding rate (fraction per 8h). Positive = longs pay shorts => crowded longs.

    Crowded longs is a mild mean-revert signal on a 5m window: negative nudge to Up.
    We flip the sign so "positive funding" => push_down.
    """
    if funding_8h is None:
        return 0.0
    # typical BTC funding: ±0.01% per 8h; cap at ±0.05%
    return -_clip(funding_8h / cap, -1.0, 1.0)


def feat_basis(basis_bps: float, cap: float = 20.0) -> float:
    """(perp - spot) in basis points. Positive = perp richer => mild long signal."""
    if basis_bps is None:
        return 0.0
    return _clip(basis_bps / cap, -1.0, 1.0)


def feat_pm_depth_imbalance(
    up_bid_size: Optional[float],
    up_ask_size: Optional[float],
    down_bid_size: Optional[float],
    down_ask_size: Optional[float],
) -> float:
    """Polymarket book imbalance. +1 = Up has thin asks / thick bids vs Down."""
    def _imb(bid, ask):
        if not bid or not ask:
            return 0.0
        s = bid + ask
        return (bid - ask) / s if s > 0 else 0.0

    up_imb = _imb(up_bid_size or 0, up_ask_size or 0)
    down_imb = _imb(down_bid_size or 0, down_ask_size or 0)
    # If Up book is more bid-heavy than Down book => signal Up.
    return _clip(up_imb - down_imb, -1.0, 1.0)


# -----------------------------------------------------------------------------
# Blended predictor
# -----------------------------------------------------------------------------

@dataclass
class PredictionComponents:
    p_base: float
    p_blended: float
    alpha: float                 # decay factor (time_left / session_len)
    features: Dict[str, float]   # raw feature values used
    contributions: Dict[str, float]  # logit contribution of each feature
    used_weights: Dict[str, float]

    def to_dict(self) -> dict:
        return {
            "p_base": round(self.p_base, 5),
            "p_up": round(self.p_blended, 5),
            "alpha": round(self.alpha, 4),
            "features": {k: round(v, 5) for k, v in self.features.items()},
            "contributions": {k: round(v, 5) for k, v in self.contributions.items()},
            "weights": self.used_weights,
        }


def blended_p_up(
    btc_now: float,
    btc_open: float,
    sigma_annual: float,
    time_left_sec: float,
    session_len_sec: int,
    features: Dict[str, float],
    weights: Dict[str, float],
    toggles: Dict[str, bool],
) -> PredictionComponents:
    """Compute blended P(Up) with per-feature toggles and weights.

    Args:
        features: raw feature values in [-1, +1] keyed by feature name.
        weights: per-feature weight (logit-space). Typical range 0.0 .. 1.5.
        toggles: per-feature bool enabling contribution.

    Returns: PredictionComponents with full audit trail (for dashboard display).
    """
    p_base = gbm_p_up(btc_now, btc_open, sigma_annual, time_left_sec, session_len_sec)
    alpha = _clip(time_left_sec / max(1, session_len_sec), 0.0, 1.0)

    logit_base = _logit(p_base)
    contributions: Dict[str, float] = {}
    used_weights: Dict[str, float] = {}
    total_adj = 0.0

    for name, raw in features.items():
        if not toggles.get(name, False):
            contributions[name] = 0.0
            continue
        w = float(weights.get(name, 0.0))
        used_weights[name] = w
        contrib = w * raw * alpha
        contributions[name] = contrib
        total_adj += contrib

    p_blended = _sigmoid(logit_base + total_adj)
    return PredictionComponents(
        p_base=p_base,
        p_blended=p_blended,
        alpha=alpha,
        features=dict(features),
        contributions=contributions,
        used_weights=used_weights,
    )
