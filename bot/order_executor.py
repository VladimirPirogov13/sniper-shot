"""Live order execution via Polymarket CLOB API.

Uses a SEPARATE subprocess to avoid SOCKS proxy contaminating
the main collector process (Binance WS, CLOB polling, etc).
"""

import os
import json
import logging
import asyncio
from dotenv import load_dotenv

_env_path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
load_dotenv(_env_path, override=True)

logger = logging.getLogger("bot.executor")

# Path to the isolated order script
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_ORDER_SCRIPT = os.path.join(_SCRIPT_DIR, "_submit_order.py")


def _creds():
    pk = os.getenv("PK")
    funder = os.getenv("FUNDER")
    api_key = os.getenv("CLOB_API_KEY")
    secret = os.getenv("CLOB_SECRET")
    passphrase = os.getenv("CLOB_PASSPHRASE")

    if not pk or pk == "YOUR_PRIVATE_KEY_WITHOUT_0x":
        raise RuntimeError("PK not set in .env — cannot submit live orders")
    if not all([funder, api_key, secret, passphrase]):
        raise RuntimeError("CLOB credentials incomplete")

    return {
        "pk": pk,
        "funder": funder,
        "api_key": api_key,
        "secret": secret,
        "passphrase": passphrase,
    }


async def _run_subprocess(payload: dict, config, timeout: int = 30) -> dict:
    env = os.environ.copy()
    if config.use_vpn_for_orders and config.vpn_proxy:
        env["HTTPS_PROXY"] = config.vpn_proxy
        env["HTTP_PROXY"] = config.vpn_proxy

    venv_python = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        "venv", "bin", "python"
    )

    proc = await asyncio.create_subprocess_exec(
        venv_python, _ORDER_SCRIPT,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=env,
    )
    stdout, stderr = await asyncio.wait_for(
        proc.communicate(input=json.dumps(payload).encode()),
        timeout=timeout,
    )

    if proc.returncode != 0:
        err = stderr.decode().strip() or stdout.decode().strip()
        raise RuntimeError(f"Order subprocess failed: {err[-300:]}")

    try:
        result = json.loads(stdout.decode().strip())
    except json.JSONDecodeError:
        raise RuntimeError(f"Invalid response: {stdout.decode()[:200]}")

    if result.get("error"):
        raise RuntimeError(result["error"])

    return result


async def submit_order(trade: dict, config) -> dict:
    """Submit order via isolated subprocess with SOCKS proxy."""
    payload = {
        **_creds(),
        "action": "submit",
        "price": trade["price"],
        "shares": trade["shares"],
        "side": trade.get("side", "BUY"),
        "token_id": trade["token_id"],
        "order_type": trade.get("order_type", "maker"),
    }
    result = await _run_subprocess(payload, config, timeout=30)
    logger.info(f"Order submitted via subprocess: {result}")
    return result


async def get_order_status(order_id: str, config) -> dict:
    """Look up order by id. Returns dict with filled/partially_filled/size_matched."""
    payload = {**_creds(), "action": "status", "order_id": order_id}
    return await _run_subprocess(payload, config, timeout=15)


async def cancel_order(order_id: str, config) -> dict:
    """Cancel an open (unfilled or partially filled) maker order."""
    payload = {**_creds(), "action": "cancel", "order_id": order_id}
    result = await _run_subprocess(payload, config, timeout=15)
    logger.info(f"Order cancel via subprocess: {result}")
    return result
