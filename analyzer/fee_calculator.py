"""Polymarket fee model for binary outcome tokens."""


def taker_fee(price, shares):
    """Calculate taker fee for a given price and number of shares.
    Formula: C * 0.072 * p * (1 - p)
    """
    return shares * 0.072 * price * (1 - price)


def effective_rate(price):
    """Effective fee rate for buyer: 0.072 * (1 - p)"""
    return 0.072 * (1 - price)


def breakeven_accuracy_taker(price):
    """Minimum accuracy needed to break even as taker."""
    fee = 0.072 * price * (1 - price)
    return (price + fee) / 1.0


def breakeven_accuracy_maker(price):
    """Minimum accuracy needed to break even as maker (0 fee)."""
    return price


def ev_taker(accuracy, price):
    """Expected value per share for taker order."""
    fee = 0.072 * price * (1 - price)
    return accuracy * (1.0 - price - fee) - (1 - accuracy) * (price + fee)


def ev_maker(accuracy, price):
    """Expected value per share for maker order (0 fee)."""
    return accuracy * (1.0 - price) - (1 - accuracy) * price


def total_cost_taker(price, shares):
    """Total cost to buy shares as taker."""
    fee = taker_fee(price, shares)
    return shares * price + fee


def total_cost_maker(price, shares):
    """Total cost to buy shares as maker."""
    return shares * price


def pnl(side, outcome, price, shares, is_taker=True):
    """Calculate P&L for a completed trade."""
    cost = total_cost_taker(price, shares) if is_taker else total_cost_maker(price, shares)
    if side == outcome:
        return shares * 1.0 - cost
    else:
        return -cost
