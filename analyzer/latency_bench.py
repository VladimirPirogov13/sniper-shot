"""Latency benchmarking for CLOB API and Polygon RPC."""

import csv
import os
import time
import requests
import logging

logger = logging.getLogger(__name__)

DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "latency")


def measure_latency():
    """Measure RTT to CLOB API and Polygon RPC."""
    os.makedirs(DATA_DIR, exist_ok=True)

    # CLOB API RTT
    try:
        t0 = time.time()
        r = requests.get("https://clob.polymarket.com/time", timeout=5)
        rtt_clob = (time.time() - t0) * 1000
    except Exception as e:
        rtt_clob = -1
        logger.error(f"CLOB RTT failed: {e}")

    # Polygon RPC RTT
    try:
        t0 = time.time()
        r = requests.post(
            "https://polygon-rpc.com",
            json={"jsonrpc": "2.0", "method": "eth_blockNumber", "params": [], "id": 1},
            timeout=5,
        )
        rtt_polygon = (time.time() - t0) * 1000
    except Exception as e:
        rtt_polygon = -1
        logger.error(f"Polygon RTT failed: {e}")

    # Gamma API RTT
    try:
        t0 = time.time()
        ts = int(time.time())
        ts_15m = ts - (ts % 900)
        r = requests.get(
            f"https://gamma-api.polymarket.com/markets",
            params={"slug": f"btc-updown-15m-{ts_15m}"},
            timeout=5,
        )
        rtt_gamma = (time.time() - t0) * 1000
    except Exception as e:
        rtt_gamma = -1
        logger.error(f"Gamma RTT failed: {e}")

    result = {
        "timestamp": time.time(),
        "rtt_clob_ms": round(rtt_clob, 1),
        "rtt_polygon_ms": round(rtt_polygon, 1),
        "rtt_gamma_ms": round(rtt_gamma, 1),
    }

    # Append to CSV
    csv_path = os.path.join(DATA_DIR, "latency.csv")
    write_header = not os.path.exists(csv_path)
    with open(csv_path, "a", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=result.keys())
        if write_header:
            writer.writeheader()
        writer.writerow(result)

    return result


def load_latency_history():
    """Load latency CSV as list of dicts."""
    csv_path = os.path.join(DATA_DIR, "latency.csv")
    if not os.path.exists(csv_path):
        return []
    with open(csv_path) as f:
        reader = csv.DictReader(f)
        return [
            {k: float(v) for k, v in row.items()}
            for row in reader
        ]


def min_safe_t_offset(rtt_ms):
    """Given CLOB RTT, what is the minimum safe T-offset?"""
    if rtt_ms < 100:
        return 5
    elif rtt_ms < 500:
        return 10
    elif rtt_ms < 2000:
        return 15
    elif rtt_ms < 5000:
        return 30
    else:
        return 60


if __name__ == "__main__":
    result = measure_latency()
    print(f"CLOB RTT: {result['rtt_clob_ms']:.0f}ms")
    print(f"Polygon RTT: {result['rtt_polygon_ms']:.0f}ms")
    print(f"Gamma RTT: {result['rtt_gamma_ms']:.0f}ms")
    print(f"Min safe T-offset: {min_safe_t_offset(result['rtt_clob_ms'])}s")
