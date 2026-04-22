"""Fair price model: estimate winning token price from BTC delta."""


def fair_price(btc_delta_pct):
    """Estimated fair price of winning token given BTC delta (in %).

    Initial calibration from 5M backtest data.
    Will be recalibrated with real collected data.
    """
    abs_d = abs(btc_delta_pct)
    if abs_d < 0.005:
        return 0.50
    if abs_d < 0.02:
        return 0.50 + (abs_d - 0.005) / 0.015 * 0.05  # 0.50-0.55
    if abs_d < 0.05:
        return 0.55 + (abs_d - 0.02) / 0.03 * 0.10  # 0.55-0.65
    if abs_d < 0.10:
        return 0.65 + (abs_d - 0.05) / 0.05 * 0.15  # 0.65-0.80
    if abs_d < 0.15:
        return 0.80 + (abs_d - 0.10) / 0.05 * 0.12  # 0.80-0.92
    return min(0.92 + (abs_d - 0.15) / 0.10 * 0.05, 0.99)  # 0.92-0.97


def mispricing(btc_delta_pct, market_price):
    """Calculate mispricing: fair - market. Positive = market underpriced."""
    fp = fair_price(btc_delta_pct)
    return fp - market_price
