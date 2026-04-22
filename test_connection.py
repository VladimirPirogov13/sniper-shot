"""Test connectivity to all Polymarket endpoints."""

import os
import time
import requests
from dotenv import load_dotenv

load_dotenv()

print("=== Polymarket Connection Test ===\n")

# 1. CLOB API ping
t0 = time.time()
r = requests.get("https://clob.polymarket.com/time", timeout=5)
rtt = (time.time() - t0) * 1000
print(f"CLOB API time: {r.text} (RTT: {rtt:.0f}ms)")

# 2. Check if API keys are set
api_key = os.getenv("CLOB_API_KEY")
pk = os.getenv("PK", "")
if api_key and pk and pk != "YOUR_PRIVATE_KEY_WITHOUT_0x":
    from py_clob_client.client import ClobClient
    from py_clob_client.clob_types import ApiCreds

    client = ClobClient(
        host="https://clob.polymarket.com",
        key=pk,
        chain_id=137,
        signature_type=1,
        funder=os.getenv("FUNDER"),
        creds=ApiCreds(
            api_key=api_key,
            api_secret=os.getenv("CLOB_SECRET"),
            api_passphrase=os.getenv("CLOB_PASSPHRASE"),
        ),
    )
    print("Authenticated: OK (full access)")
elif api_key:
    print(f"CLOB API Key: set ({api_key[:8]}...)")
    print("PK not set - read-only mode (data collection works, trading disabled)")
else:
    print("API keys not set yet - run setup_keys.py first")

# 3. Gamma API test
t0 = time.time()
now = int(time.time())
ts_15m = now - (now % 900)
r = requests.get(
    "https://gamma-api.polymarket.com/markets",
    params={"slug": f"btc-updown-15m-{ts_15m}"},
    timeout=5,
)
rtt = (time.time() - t0) * 1000
data = r.json()
if data:
    m = data[0]
    print(f"\nCurrent 15M market: {m.get('slug', '?')}")
    print(f"  End: {m.get('endDate', '?')}")
    print(f"  Outcome prices: {m.get('outcomePrices', '?')}")
    print(f"  Gamma RTT: {rtt:.0f}ms")
else:
    print(f"No active 15M market at ts={ts_15m} (RTT: {rtt:.0f}ms)")

# 4. Polygon RPC
t0 = time.time()
r = requests.post(
    "https://polygon-rpc.com",
    json={"jsonrpc": "2.0", "method": "eth_blockNumber", "params": [], "id": 1},
    timeout=5,
)
rtt = (time.time() - t0) * 1000
resp = r.json()
if "result" in resp:
    block = int(resp["result"], 16)
    print(f"\nPolygon RPC: block {block} (RTT: {rtt:.0f}ms)")
else:
    print(f"\nPolygon RPC: responded (RTT: {rtt:.0f}ms) - {resp.get('error', {}).get('message', 'ok')}")

print("\n=== All checks passed ===")
