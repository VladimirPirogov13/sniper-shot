"""Sniper M5 — aiohttp routes. Mirrors prophet_routes structure."""

from __future__ import annotations

import json
import os

from aiohttp import web

from bot.sniper_m5 import (
    CONFIG_PATH,
    STATE_PATH,
    TRADES_PATH,
    SniperM5Config,
)


def _load_json(path: str) -> dict:
    try:
        with open(path, "r") as f:
            return json.load(f) or {}
    except Exception:
        return {}


async def api_sniper_state(request: web.Request) -> web.Response:
    return web.json_response({
        "state": _load_json(STATE_PATH),
        "config": _load_json(CONFIG_PATH),
    })


async def api_sniper_config_update(request: web.Request) -> web.Response:
    body = await request.json()
    cfg = SniperM5Config.load()
    allowed = {f.name for f in SniperM5Config.__dataclass_fields__.values()}
    for k, v in (body or {}).items():
        if k in allowed:
            setattr(cfg, k, v)
    cfg.save()
    return web.json_response({"ok": True, "config": cfg.__dict__})


async def api_sniper_toggle(request: web.Request) -> web.Response:
    cfg = SniperM5Config.load()
    cfg.enabled = not cfg.enabled
    cfg.save()
    return web.json_response({"ok": True, "enabled": cfg.enabled})


async def api_sniper_to_live(request: web.Request) -> web.Response:
    cfg = SniperM5Config.load()
    cfg.paper_mode = False
    cfg.save()
    return web.json_response({"ok": True, "paper_mode": False})


async def api_sniper_to_paper(request: web.Request) -> web.Response:
    cfg = SniperM5Config.load()
    cfg.paper_mode = True
    cfg.save()
    return web.json_response({"ok": True, "paper_mode": True})


async def api_sniper_trades(request: web.Request) -> web.Response:
    try:
        limit = int(request.query.get("limit", "80"))
    except (TypeError, ValueError):
        limit = 80
    if not os.path.exists(TRADES_PATH):
        return web.json_response({"ok": True, "trades": []})
    try:
        with open(TRADES_PATH, "r") as f:
            data = json.load(f) or []
    except Exception as e:
        return web.json_response({"ok": False, "reason": str(e), "trades": []})
    data_sorted = sorted(data, key=lambda r: r.get("ts", 0), reverse=True)[:limit]
    return web.json_response({"ok": True, "trades": data_sorted})


async def api_sniper_reset_counters(request: web.Request) -> web.Response:
    state = _load_json(STATE_PATH)
    keep = {
        "running", "paper_mode", "session_slug", "session_ts_start",
        "session_ts_end", "session_btc_open", "session_phase",
        "last_update_ts", "position_side", "position_qty",
        "position_avg_price", "position_raw_fill_price", "position_opened_at",
        "pending_order_id", "pending_side", "pending_token_id",
        "pending_qty", "pending_submitted_at", "last_error", "last_snapshot",
    }
    new_state = {k: v for k, v in state.items() if k in keep}
    new_state.update({
        "bank": 1000.0,
        "pnl_today": 0.0,
        "pnl_total": 0.0,
        "trades_today": 0,
        "trades_this_session": 0,
        "wins_today": 0,
        "losses_today": 0,
    })
    try:
        with open(STATE_PATH, "w") as f:
            json.dump(new_state, f, indent=2)
        with open(TRADES_PATH, "w") as f:
            json.dump([], f)
    except Exception as e:
        return web.json_response({"ok": False, "reason": str(e)}, status=500)
    return web.json_response({"ok": True})


def attach_sniper_m5_routes(app: web.Application) -> None:
    app.router.add_get("/api/sniper/btc/m5/state", api_sniper_state)
    app.router.add_post("/api/sniper/btc/m5/config", api_sniper_config_update)
    app.router.add_post("/api/sniper/btc/m5/toggle", api_sniper_toggle)
    app.router.add_post("/api/sniper/btc/m5/live", api_sniper_to_live)
    app.router.add_post("/api/sniper/btc/m5/paper", api_sniper_to_paper)
    app.router.add_get("/api/sniper/btc/m5/trades", api_sniper_trades)
    app.router.add_post("/api/sniper/btc/m5/reset_counters", api_sniper_reset_counters)
