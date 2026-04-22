"""Main collector: runs Chainlink WS, CLOB pollers, and Market Finder in parallel.
Tracks both 15m and 5m markets simultaneously."""

import asyncio
import logging
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from dotenv import load_dotenv
load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"), override=True)

# NOTE: Do NOT set global HTTPS_PROXY here — it breaks Binance WebSocket.
# Proxy is set only in order_executor.py before creating ClobClient for live orders.

from collector.chainlink_ws import ChainlinkFeed
from collector.clob_poller import ClobPoller
from collector.market_finder import MarketFinder
from collector.session_writer import SessionWriter
from bot.joystick import JoystickBot
from bot.joystick_live import JoystickLiveBot
from bot.scalper_live import ScalperLiveBot
from bot.scalper_live_eth import ScalperLiveEthBot
from bot.scalper_15m import Scalper15mBot
from bot.prophet_btc_m5 import ProphetBtcM5Bot
from bot.sniper_m5 import SniperM5Bot
from collector.binance_extras import BinanceExtras

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(name)s] %(levelname)s: %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("collector")


class SessionTracker:
    """Tracks a single market timeframe (15m or 5m)."""

    def __init__(self, label):
        self.label = label
        self.poller = ClobPoller()
        self.writer = SessionWriter()
        self.active_slug = None
        self.btc_open = None
        self.save_counter = 0

    def tick(self, market, chainlink, now):
        if not market:
            return

        slug = market["slug"]
        ts_end = market["ts_end"]

        # Skip markets that already ended
        if now >= ts_end:
            if self.active_slug == slug and self.writer.current_session:
                self.writer.end_session(chainlink.price)
                self.active_slug = None
                self.btc_open = None
            elif self.active_slug == slug:
                self.active_slug = None
            return

        # New session detected
        if slug != self.active_slug:
            if self.active_slug and self.writer.current_session:
                self.writer.end_session(chainlink.price)

            btc_price = chainlink.price
            btc_fresh = btc_price and (time.time() - chainlink.last_update) < 10
            if not btc_fresh:
                self.active_slug = slug
                return

            self.active_slug = slug
            self.btc_open = btc_price
            self.poller.set_tokens(market["up_token_id"], market["down_token_id"])
            self.writer.start_session(market, btc_price)
            logger.info(f"[{self.label}] Session: {slug}, BTC=${btc_price:.2f}")

        # Record tick
        if self.writer.current_session and now < ts_end and chainlink.price:
            snap = self.poller.snapshot()
            self.writer.add_tick(chainlink.price, snap, self.btc_open)
            self.save_counter += 1
            # Save to disk every 3 ticks (3 sec) — live feel on dashboard
            if self.save_counter % 3 == 0:
                self.writer.save_partial()
            if self.save_counter % 60 == 0:
                remaining = ts_end - now
                n = len(self.writer.current_session["ticks"])
                logger.info(
                    f"  {slug}: {n} ticks, BTC=${chainlink.price:.2f}, "
                    f"up_mid={snap.get('up_mid')}, {remaining}s left"
                )


async def session_loop(chainlink, finder, tracker_5m, tracker_15m):
    """Main loop: tick 5m and 15m trackers every second."""
    logger.info("Waiting for BTC price feed...")
    for _ in range(30):
        if chainlink.price and (time.time() - chainlink.last_update) < 5:
            break
        await asyncio.sleep(1)

    if chainlink.price:
        logger.info(f"BTC price feed active: ${chainlink.price:.2f}")
    else:
        logger.warning("BTC price not available after 30s, starting anyway")

    while True:
        await asyncio.sleep(1)
        now = int(time.time())
        tracker_5m.tick(finder.current_5m, chainlink, now)
        tracker_15m.tick(finder.current_15m, chainlink, now)


async def eth_session_loop(chainlink_eth, finder_eth, tracker_eth_5m):
    """ETH tracker loop: 5m window only."""
    logger.info("Waiting for ETH price feed...")
    for _ in range(30):
        if chainlink_eth.price and (time.time() - chainlink_eth.last_update) < 5:
            break
        await asyncio.sleep(1)

    if chainlink_eth.price:
        logger.info(f"ETH price feed active: ${chainlink_eth.price:.2f}")
    else:
        logger.warning("ETH price not available after 30s, starting anyway")

    while True:
        await asyncio.sleep(1)
        now = int(time.time())
        tracker_eth_5m.tick(finder_eth.current_5m, chainlink_eth, now)


async def main():
    logger.info("Starting Sniper Shot Collector (BTC 5m+15m + ETH 5m + 7 bots)...")

    # BTC feed + finder
    chainlink = ChainlinkFeed(asset="btc")
    finder = MarketFinder(asset="btc")
    tracker_5m = SessionTracker("5m")
    tracker_15m = SessionTracker("15m")

    # ETH feed + finder (5m only for now)
    chainlink_eth = ChainlinkFeed(asset="eth")
    finder_eth = MarketFinder(asset="eth")
    tracker_eth_5m = SessionTracker("eth-5m")

    # 5m bots (BTC)
    joystick_bot = JoystickBot(chainlink, tracker_5m.poller, tracker_5m.poller, finder)
    joystick_live_bot = JoystickLiveBot(chainlink, tracker_5m.poller, tracker_5m.poller, finder)
    scalper_live_bot = ScalperLiveBot(chainlink, tracker_5m.poller, tracker_5m.poller, finder)
    # 15m bot (BTC)
    scalper_15m_bot = Scalper15mBot(chainlink, tracker_5m.poller, tracker_15m.poller, finder)
    # 5m bot (ETH)
    scalper_live_eth_bot = ScalperLiveEthBot(
        chainlink_eth, tracker_eth_5m.poller, tracker_eth_5m.poller, finder_eth
    )

    # Prophet BTC M5 (predictor + trader, isolated from scalper_live)
    binance_extras = BinanceExtras()
    prophet_btc_m5_bot = ProphetBtcM5Bot(
        chainlink, tracker_5m, finder, binance_extras=binance_extras
    )

    # Sniper M5 — late-window BTC sniper (τ ∈ [10..35]s)
    sniper_m5_bot = SniperM5Bot(chainlink, tracker_5m, finder)

    tasks = [
        # BTC infra
        asyncio.create_task(chainlink.connect()),
        asyncio.create_task(tracker_5m.poller.poll(interval=1.0)),
        asyncio.create_task(tracker_15m.poller.poll(interval=1.0)),
        asyncio.create_task(finder.poll(interval=10)),
        asyncio.create_task(session_loop(chainlink, finder, tracker_5m, tracker_15m)),
        # BTC bots
        asyncio.create_task(joystick_bot.run()),
        asyncio.create_task(joystick_live_bot.run()),
        asyncio.create_task(scalper_live_bot.run()),
        asyncio.create_task(scalper_15m_bot.run()),
        # ETH infra
        asyncio.create_task(chainlink_eth.connect()),
        asyncio.create_task(tracker_eth_5m.poller.poll(interval=1.0)),
        asyncio.create_task(finder_eth.poll(interval=10)),
        asyncio.create_task(eth_session_loop(chainlink_eth, finder_eth, tracker_eth_5m)),
        # ETH bot
        asyncio.create_task(scalper_live_eth_bot.run()),
        # Prophet BTC M5
        asyncio.create_task(binance_extras.poll(interval=1.0)),
        asyncio.create_task(prophet_btc_m5_bot.run()),
        # Sniper M5 (late-window)
        asyncio.create_task(sniper_m5_bot.run()),
    ]

    logger.info("All tasks started (BTC 5m+15m + ETH 5m + 7 bots, sandbox scalper archived).")

    try:
        await asyncio.gather(*tasks)
    except asyncio.CancelledError:
        logger.info("Collector shutting down...")
        chainlink.stop()
        chainlink_eth.stop()
        finder.stop()
        finder_eth.stop()
        for t in [tracker_5m, tracker_15m, tracker_eth_5m]:
            t.poller.stop()
            if t.writer.current_session:
                t.writer.save_partial()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        logger.info("Collector stopped by user.")
