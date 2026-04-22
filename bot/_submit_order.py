#!/usr/bin/env python3
"""Isolated order submission script — runs in subprocess with SOCKS proxy.

Reads JSON from stdin, performs action, writes JSON result to stdout.
SOCKS proxy is set via HTTPS_PROXY/HTTP_PROXY env vars BEFORE import.

Supports actions:
  - submit (default): create and post a new order (BUY/SELL, maker/taker)
  - status:  query an order by id — returns status + size_matched
  - cancel:  cancel an order by id
"""

import sys
import os
import json


def _make_client(payload):
    from py_clob_client.client import ClobClient
    from py_clob_client.clob_types import ApiCreds
    return ClobClient(
        host="https://clob.polymarket.com",
        key=payload["pk"],
        chain_id=137,
        signature_type=2,  # GNOSIS_SAFE
        funder=payload["funder"],
        creds=ApiCreds(
            api_key=payload["api_key"],
            api_secret=payload["secret"],
            api_passphrase=payload["passphrase"],
        ),
    )


def _action_submit(client, payload):
    from py_clob_client.clob_types import OrderArgs, OrderType
    from py_clob_client.order_builder.constants import BUY, SELL

    side = SELL if payload.get("side", "BUY") == "SELL" else BUY

    order_args = OrderArgs(
        price=payload["price"],
        size=float(payload["shares"]),
        side=side,
        token_id=payload["token_id"],
    )

    order_type = OrderType.GTC if payload.get("order_type") == "maker" else OrderType.FOK

    signed = client.create_order(order_args)
    response = client.post_order(signed, order_type)

    order_id = None
    if isinstance(response, dict):
        order_id = response.get("orderId") or response.get("orderID") or response.get("id")

    return {
        "status": "submitted_live",
        "order_id": order_id,
        "response": str(response)[:500],
        "side": payload.get("side", "BUY"),
    }


def _action_status(client, payload):
    order_id = payload["order_id"]
    # py_clob_client exposes get_order(order_id) returning dict with status, size_matched, etc.
    try:
        info = client.get_order(order_id)
    except Exception as e:
        return {"error": f"status lookup failed: {str(e)[:200]}", "order_id": order_id}

    if not isinstance(info, dict):
        return {"order_id": order_id, "raw": str(info)[:300]}

    # Normalize a few useful fields
    size_matched = info.get("size_matched") or info.get("sizeMatched") or 0
    try:
        size_matched = float(size_matched)
    except (TypeError, ValueError):
        size_matched = 0.0

    original_size = info.get("original_size") or info.get("size") or 0
    try:
        original_size = float(original_size)
    except (TypeError, ValueError):
        original_size = 0.0

    st = (info.get("status") or "").upper()
    filled = size_matched > 0 and (original_size == 0 or size_matched >= original_size - 1e-9)

    return {
        "order_id": order_id,
        "order_status": st,
        "size_matched": size_matched,
        "original_size": original_size,
        "filled": filled,
        "partially_filled": size_matched > 0 and not filled,
        "raw": {k: info.get(k) for k in (
            "status", "size_matched", "original_size", "price", "side", "asset_id"
        ) if k in info},
    }


def _action_cancel(client, payload):
    order_id = payload["order_id"]
    try:
        resp = client.cancel(order_id=order_id)
    except Exception as e:
        return {"error": f"cancel failed: {str(e)[:200]}", "order_id": order_id}
    return {"order_id": order_id, "cancel_response": str(resp)[:300]}


def main():
    payload = json.loads(sys.stdin.read())
    action = payload.get("action", "submit")

    try:
        client = _make_client(payload)
        if action == "submit":
            result = _action_submit(client, payload)
        elif action == "status":
            result = _action_status(client, payload)
        elif action == "cancel":
            result = _action_cancel(client, payload)
        else:
            result = {"error": f"unknown action: {action}"}
        print(json.dumps(result))
    except Exception as e:
        print(json.dumps({"error": str(e)[:500]}))
        sys.exit(0)


if __name__ == "__main__":
    main()
