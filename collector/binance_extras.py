"""Binance extras: L2 depth imbalance, funding rate, perp-spot basis.

Polled at ~1s via REST (simpler than WS for v1; upgrade later if latency matters).
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from typing import Deque, Optional, Tuple

import aiohttp

logger = logging.getLogger(__name__)


SPOT_BASE = "https://api.binance.com"
FUT_BASE = "https://fapi.binance.com"


class BinanceExtras:
    """Snapshot-style collector for BTC imbalance + funding + basis + CVD proxy."""

    def __init__(self):
        # Depth imbalance (top-20 levels on spot)
        self.bid_depth_usd: Optional[float] = None
        self.ask_depth_usd: Optional[float] = None
        # Funding (per 8h fraction) on BTCUSDT perp
        self.funding_rate_8h: Optional[float] = None
        # Basis in bps: (mark_perp - index_spot) / index_spot * 10000
        self.basis_bps: Optional[float] = None
        # CVD proxy: 5s net-signed USD volume from /api/v3/trades
        self.cvd_5s_usd: Optional[float] = None
        self.volume_60s_usd: Optional[float] = None

        # Internals
        self._trade_history: Deque[Tuple[float, float, bool]] = deque(maxlen=2048)
        # Each item: (ts, qty_usd, is_buyer_maker). If is_buyer_maker=True, the
        # aggressive side was the seller => signed contribution is NEGATIVE.
        self._last_trade_id: Optional[int] = None
        self.last_update: float = 0.0
        self._running = False
        self._logged_first = False

    def stop(self):
        self._running = False

    async def poll(self, interval: float = 1.0):
        self._running = True
        async with aiohttp.ClientSession() as session:
            while self._running:
                try:
                    await self._tick(session)
                except Exception as e:
                    logger.debug(f"BinanceExtras tick error: {e}")
                await asyncio.sleep(interval)

    async def _tick(self, session: aiohttp.ClientSession):
        timeout = aiohttp.ClientTimeout(total=5)
        results = await asyncio.gather(
            self._fetch_json(session, f"{SPOT_BASE}/api/v3/depth",
                             {"symbol": "BTCUSDT", "limit": 20}, timeout),
            self._fetch_json(session, f"{FUT_BASE}/fapi/v1/premiumIndex",
                             {"symbol": "BTCUSDT"}, timeout),
            self._fetch_json(session, f"{SPOT_BASE}/api/v3/trades",
                             {"symbol": "BTCUSDT", "limit": 500}, timeout),
            return_exceptions=True,
        )
        self._apply_depth(results[0])
        self._apply_premium(results[1])
        self._apply_trades(results[2])
        self.last_update = time.time()
        if not self._logged_first and self.bid_depth_usd:
            self._logged_first = True
            logger.info(
                f"BinanceExtras first data: depth_bid=${self.bid_depth_usd:.0f} "
                f"depth_ask=${self.ask_depth_usd:.0f} funding={self.funding_rate_8h} "
                f"basis_bps={self.basis_bps}"
            )

    @staticmethod
    async def _fetch_json(session, url, params, timeout):
        async with session.get(url, params=params, timeout=timeout) as r:
            if r.status != 200:
                return None
            return await r.json(content_type=None)

    def _apply_depth(self, payload):
        if not isinstance(payload, dict):
            return
        bids = payload.get("bids") or []
        asks = payload.get("asks") or []
        try:
            bid_usd = sum(float(p) * float(q) for p, q in bids)
            ask_usd = sum(float(p) * float(q) for p, q in asks)
            self.bid_depth_usd = bid_usd
            self.ask_depth_usd = ask_usd
        except (TypeError, ValueError):
            pass

    def _apply_premium(self, payload):
        if not isinstance(payload, dict):
            return
        try:
            mark = float(payload.get("markPrice", 0))
            index = float(payload.get("indexPrice", 0))
            funding = payload.get("lastFundingRate")
            if index > 0 and mark > 0:
                self.basis_bps = (mark - index) / index * 10000.0
            if funding is not None:
                self.funding_rate_8h = float(funding)
        except (TypeError, ValueError):
            pass

    def _apply_trades(self, payload):
        if not isinstance(payload, list):
            return
        now = time.time()
        for t in payload:
            try:
                tid = int(t["id"])
            except (KeyError, TypeError, ValueError):
                continue
            if self._last_trade_id is not None and tid <= self._last_trade_id:
                continue
            try:
                ts = float(t["time"]) / 1000.0
                qty = float(t["qty"])
                price = float(t["price"])
                is_buyer_maker = bool(t.get("isBuyerMaker"))
            except (KeyError, TypeError, ValueError):
                continue
            self._trade_history.append((ts, qty * price, is_buyer_maker))
            self._last_trade_id = tid

        # Expire old entries
        while self._trade_history and now - self._trade_history[0][0] > 60.0:
            self._trade_history.popleft()

        # Recompute aggregates
        cvd_5s = 0.0
        vol_60s = 0.0
        for ts, usd, bm in self._trade_history:
            age = now - ts
            signed = -usd if bm else usd  # buyer-maker => taker was seller
            vol_60s += usd
            if age <= 5.0:
                cvd_5s += signed
        self.cvd_5s_usd = cvd_5s
        self.volume_60s_usd = vol_60s

    def snapshot(self) -> dict:
        return {
            "bid_depth_usd": self.bid_depth_usd,
            "ask_depth_usd": self.ask_depth_usd,
            "funding_rate_8h": self.funding_rate_8h,
            "basis_bps": self.basis_bps,
            "cvd_5s_usd": self.cvd_5s_usd,
            "volume_60s_usd": self.volume_60s_usd,
            "last_update": self.last_update,
        }
