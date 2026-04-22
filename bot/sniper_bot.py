"""Dry-run Sniper bot logic."""

import logging

logger = logging.getLogger(__name__)


class SniperBot:
    def __init__(self, config):
        self.T_OFFSET = config.get("t_offset", 15)
        self.MIN_DELTA = config.get("min_delta", 0.01)
        self.TRADE_SIZE = config.get("trade_size", 5)
        self.ORDER_TYPE = config.get("order_type", "taker")
        self.MAKER_PRICE = config.get("maker_price", 0.90)

    def evaluate(self, session_data, t):
        """Evaluate whether to enter at tick t. Returns trade dict or None."""
        duration = session_data["ts_end"] - session_data["ts_start"]
        time_left = duration - t

        if time_left != self.T_OFFSET:
            return None

        if t >= len(session_data["ticks"]):
            return None

        tick = session_data["ticks"][t]
        btc_delta = tick.get("btc_delta_pct", 0)

        if abs(btc_delta) < self.MIN_DELTA:
            return None

        side = "Up" if btc_delta > 0 else "Down"

        if self.ORDER_TYPE == "taker":
            price_key = f"{'up' if side == 'Up' else 'down'}_ask"
            price = tick.get(price_key)
            if not price or price <= 0:
                return None
            fee = self.TRADE_SIZE * 0.072 * price * (1 - price)
            cost = self.TRADE_SIZE * price + fee
        else:
            price = self.MAKER_PRICE
            fee = 0
            cost = self.TRADE_SIZE * price

        return {
            "side": side,
            "price": price,
            "size": self.TRADE_SIZE,
            "fee": round(fee, 4),
            "cost": round(cost, 4),
            "btc_delta": btc_delta,
            "time_left": time_left,
            "order_type": self.ORDER_TYPE,
            "tick_index": t,
        }

    @staticmethod
    def calculate_pnl(trade, outcome):
        if trade["side"] == outcome:
            return round(trade["size"] * 1.0 - trade["cost"], 4)
        else:
            return round(-trade["cost"], 4)
