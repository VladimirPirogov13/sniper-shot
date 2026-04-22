"""Discover current BTC Up/Down markets via Gamma API."""

import asyncio
import json
import time
import logging
import aiohttp

logger = logging.getLogger(__name__)

GAMMA_URL = "https://gamma-api.polymarket.com/markets"


class MarketFinder:
    def __init__(self, asset: str = "btc"):
        self.asset = asset.lower()
        self.current_15m = None
        self.current_5m = None
        self._running = False

    async def poll(self, interval=10):
        """Poll for current markets every `interval` seconds."""
        self._running = True
        async with aiohttp.ClientSession() as session:
            while self._running:
                try:
                    await self._update(session)
                except Exception as e:
                    logger.error(f"MarketFinder error: {e}")
                await asyncio.sleep(interval)

    async def _update(self, session):
        now = int(time.time())

        # Find current 15m window
        ts_15m = now - (now % 900)
        m15 = await self._fetch_market(session, "15m", ts_15m)
        if m15:
            self.current_15m = m15

        # Find current 5m window
        ts_5m = now - (now % 300)
        m5 = await self._fetch_market(session, "5m", ts_5m)
        if m5:
            self.current_5m = m5

    async def _fetch_market(self, session, timeframe, ts):
        slug = f"{self.asset}-updown-{timeframe}-{ts}"
        try:
            async with session.get(
                GAMMA_URL,
                params={"slug": slug},
                timeout=aiohttp.ClientTimeout(total=5),
            ) as resp:
                if resp.status != 200:
                    return None
                data = await resp.json()
                if not data:
                    return None
                m = data[0]
                raw_tokens = m.get("clobTokenIds", [])
                # Gamma API returns clobTokenIds as JSON string, not array
                if isinstance(raw_tokens, str):
                    try:
                        tokens = json.loads(raw_tokens)
                    except json.JSONDecodeError:
                        tokens = []
                else:
                    tokens = raw_tokens

                return {
                    "slug": slug,
                    "market_type": timeframe,
                    "condition_id": m.get("conditionId", ""),
                    "ts_start": ts,
                    "ts_end": ts + (900 if timeframe == "15m" else 300),
                    "up_token_id": tokens[0] if len(tokens) > 0 else "",
                    "down_token_id": tokens[1] if len(tokens) > 1 else "",
                    "end_date": m.get("endDate", ""),
                }
        except Exception as e:
            logger.debug(f"No market for {slug}: {e}")
            return None

    def stop(self):
        self._running = False
