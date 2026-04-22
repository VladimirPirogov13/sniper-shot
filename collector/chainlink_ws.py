"""Crypto/USD price feed — hybrid approach:
1. Primary: Binance WebSocket for high-frequency ticks
2. Secondary: Chainlink on-chain oracle (Polygon) for authoritative drift correction
3. Supports multiple assets (BTC, ETH) via `asset` constructor param
"""

import asyncio
import json
import time
import logging
import aiohttp
import websockets

# Polymarket Chainlink HTTP endpoint (authoritative for market resolution)
POLY_PRICE_URL = "https://clob.polymarket.com/prices-history"  # fallback
# Alternative: hit Chainlink oracle directly via gamma
GAMMA_TICK_URL = "https://gamma-api.polymarket.com/live-data/crypto"

POLYGON_RPC = "https://polygon-rpc.com"
# latestRoundData() selector
LATEST_ROUND_DATA = "0xfeaf968c"

# Asset registry: binance symbol + Chainlink Polygon aggregator
ASSETS = {
    "btc": {
        "binance_symbol": "btcusdt",
        "chainlink_contract": "0xc907E116054Ad103354f2D350FD2514433D57F6f",
        "label": "BTC",
    },
    "eth": {
        "binance_symbol": "ethusdt",
        "chainlink_contract": "0xF9680D99D6C9589e2a93a78A04A279e509205945",
        "label": "ETH",
    },
}


class ChainlinkFeed:
    """Crypto price feed with Binance as primary WebSocket + Chainlink drift correction."""

    def __init__(self, asset: str = "btc"):
        asset = asset.lower()
        if asset not in ASSETS:
            raise ValueError(f"Unsupported asset: {asset}. Available: {list(ASSETS)}")
        self.asset = asset
        cfg = ASSETS[asset]
        self.binance_symbol = cfg["binance_symbol"]
        self.chainlink_contract = cfg["chainlink_contract"]
        self.label = cfg["label"]
        self.binance_ws_url = f"wss://stream.binance.com:9443/ws/{self.binance_symbol}@trade"

        # Logger suffixed with asset for distinguishable logs
        self.logger = logging.getLogger(f"{__name__}.{asset}")

        self.price = None  # Authoritative price
        self.binance_price = None  # Raw Binance spot price
        self.chainlink_price = None  # Chainlink reference price
        self.drift = 0.0  # chainlink - binance (slowly updated)
        self.last_update = 0.0
        self.last_chainlink_sync = 0.0
        self.latency_samples = []
        self._running = False

    async def connect(self):
        """Run all feeds in parallel."""
        self._running = True
        tasks = [
            asyncio.create_task(self._binance_loop()),
            asyncio.create_task(self._chainlink_sync_loop()),
        ]
        try:
            await asyncio.gather(*tasks)
        finally:
            for t in tasks:
                t.cancel()

    async def _binance_loop(self):
        """Primary feed: Binance WebSocket — high frequency, reliable."""
        while self._running:
            try:
                async with websockets.connect(self.binance_ws_url, ping_interval=20) as ws:
                    self.logger.info(f"Connected to Binance {self.label}/USDT feed")
                    async for msg in ws:
                        try:
                            data = json.loads(msg)
                            if "p" in data:
                                self.binance_price = float(data["p"])
                                # Apply drift correction from Chainlink
                                self.price = self.binance_price + self.drift
                                self.last_update = time.time()
                        except (json.JSONDecodeError, ValueError):
                            pass
            except Exception as e:
                self.logger.warning(f"Binance WS disconnected: {e}, retry in 2s")
                await asyncio.sleep(2)

    async def _chainlink_sync_loop(self):
        """Sync drift with Chainlink on-chain oracle every 30s.
        Reads the aggregator contract directly on Polygon.
        This is the AUTHORITATIVE price that Polymarket uses for settlement.
        """
        # Minimum sanity price for drift acceptance: ETH prices can be <10k,
        # BTC is typically >10k. Use a permissive floor per-asset.
        min_ref_price = 100.0 if self.asset == "eth" else 10000.0
        max_drift_abs = 500.0  # max |drift| in USD considered sane

        while self._running:
            await asyncio.sleep(30)
            try:
                async with aiohttp.ClientSession() as session:
                    payload = {
                        "jsonrpc": "2.0",
                        "method": "eth_call",
                        "params": [
                            {"to": self.chainlink_contract, "data": LATEST_ROUND_DATA},
                            "latest",
                        ],
                        "id": 1,
                    }
                    async with session.post(
                        POLYGON_RPC,
                        json=payload,
                        timeout=aiohttp.ClientTimeout(total=8),
                    ) as resp:
                        data = await resp.json()
                        hex_result = data.get("result", "")
                        if hex_result and len(hex_result) >= 194:
                            # latestRoundData returns: roundId, answer, startedAt, updatedAt, answeredInRound
                            # answer is int256 at offset 64 (second 32-byte slot)
                            answer_hex = hex_result[66:130]
                            answer = int(answer_hex, 16)
                            # Handle negative (2's complement)
                            if answer > 2**255:
                                answer -= 2**256
                            ref_price = answer / 1e8  # 8 decimals
                            if ref_price > min_ref_price and self.binance_price:
                                new_drift = ref_price - self.binance_price
                                if abs(new_drift) < max_drift_abs:
                                    # Aggressive smoothing: 50/50 weight
                                    self.drift = 0.5 * self.drift + 0.5 * new_drift
                                    self.chainlink_price = ref_price
                                    self.last_chainlink_sync = time.time()
                                    self.logger.info(
                                        f"Chainlink sync: binance=${self.binance_price:.2f}, "
                                        f"chainlink=${ref_price:.2f}, drift={self.drift:+.2f}"
                                    )
            except Exception as e:
                self.logger.debug(f"Chainlink on-chain sync skipped: {e}")

    def stop(self):
        self._running = False
