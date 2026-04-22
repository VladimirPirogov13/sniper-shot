"""Poll CLOB REST API for token midpoints and spreads every second."""

import asyncio
import time
import logging
import aiohttp

logger = logging.getLogger(__name__)

CLOB_BASE = "https://clob.polymarket.com"


class ClobPoller:
    def __init__(self):
        self.up_mid = None
        self.down_mid = None
        self.up_bid = None
        self.up_ask = None
        self.down_bid = None
        self.down_ask = None
        self.spread_up = None
        self.spread_down = None
        self.last_update = 0.0
        self._running = False
        self._up_token = None
        self._down_token = None

    def set_tokens(self, up_token_id, down_token_id):
        self._up_token = up_token_id
        self._down_token = down_token_id

    async def poll(self, interval=1.0):
        self._running = True
        async with aiohttp.ClientSession() as session:
            while self._running:
                if self._up_token and self._down_token:
                    try:
                        await self._fetch_all(session)
                    except Exception as e:
                        logger.debug(f"CLOB poll error: {e}")
                await asyncio.sleep(interval)

    async def _fetch_all(self, session):
        timeout = aiohttp.ClientTimeout(total=5)
        tasks = [
            self._get_json(session, f"{CLOB_BASE}/midpoint", {"token_id": self._up_token}, timeout),
            self._get_json(session, f"{CLOB_BASE}/midpoint", {"token_id": self._down_token}, timeout),
            self._get_json(session, f"{CLOB_BASE}/spread", {"token_id": self._up_token}, timeout),
            self._get_json(session, f"{CLOB_BASE}/spread", {"token_id": self._down_token}, timeout),
        ]
        results = await asyncio.gather(*tasks, return_exceptions=True)

        def safe_float(val):
            if val is None:
                return None
            try:
                v = float(val)
                return v if v > 0 else None
            except (ValueError, TypeError):
                return None

        if not isinstance(results[0], Exception) and results[0] is not None:
            # midpoint response can be {"mid": "0.505"} or just "0.505"
            r = results[0]
            if isinstance(r, dict):
                self.up_mid = safe_float(r.get("mid"))
            elif isinstance(r, (str, int, float)):
                self.up_mid = safe_float(r)

        if not isinstance(results[1], Exception) and results[1] is not None:
            r = results[1]
            if isinstance(r, dict):
                self.down_mid = safe_float(r.get("mid"))
            elif isinstance(r, (str, int, float)):
                self.down_mid = safe_float(r)

        # /spread returns either {"spread": "X"} (single number) or {"bid":..,"ask":..}.
        # Handle both; if only spread+mid known, derive symmetric bid/ask around mid.
        def _apply_spread(payload, mid):
            if not isinstance(payload, dict):
                return None, None, None
            bid = safe_float(payload.get("bid"))
            ask = safe_float(payload.get("ask"))
            sp = safe_float(payload.get("spread"))
            if bid is not None and ask is not None:
                return bid, ask, (ask - bid)
            if sp is not None and mid is not None:
                half = sp / 2
                return max(0.0, mid - half), min(1.0, mid + half), sp
            return None, None, sp

        if not isinstance(results[2], Exception) and results[2] is not None:
            self.up_bid, self.up_ask, self.spread_up = _apply_spread(results[2], self.up_mid)

        if not isinstance(results[3], Exception) and results[3] is not None:
            self.down_bid, self.down_ask, self.spread_down = _apply_spread(results[3], self.down_mid)

        self.last_update = time.time()

        # Log first successful fetch
        if not hasattr(self, '_logged_first') and (self.up_mid or self.down_mid):
            self._logged_first = True
            logger.info(f"CLOB first data: up_mid={self.up_mid}, down_mid={self.down_mid}")

    async def _get_json(self, session, url, params, timeout):
        async with session.get(url, params=params, timeout=timeout) as resp:
            if resp.status == 200:
                text = await resp.text()
                # API may return plain number or JSON
                try:
                    import json
                    return json.loads(text)
                except (json.JSONDecodeError, ValueError):
                    return text.strip()
            else:
                if not hasattr(self, '_logged_error'):
                    self._logged_error = True
                    logger.warning(f"CLOB {url} returned {resp.status}")
                return None

    def snapshot(self):
        return {
            "up_mid": self.up_mid,
            "down_mid": self.down_mid,
            "up_bid": self.up_bid,
            "up_ask": self.up_ask,
            "down_bid": self.down_bid,
            "down_ask": self.down_ask,
            "spread_up": self.spread_up,
            "spread_down": self.spread_down,
        }

    def stop(self):
        self._running = False
