"""Prophet BTC M5 — aiohttp routes.

Keeps bot-specific HTTP handlers out of the main server.py. Integrate by:

    from dashboard.prophet_routes import attach_prophet_routes
    attach_prophet_routes(app, prophet_bot=prophet_bot)

The bot instance is optional — if None, the routes will still serve read-only
data from the state file on disk (useful before the bot has been spawned).
"""

from __future__ import annotations

import json
import os
from typing import Optional

from aiohttp import web

from bot.prophet_btc_m5 import (
    CONFIG_PATH,
    FEATURE_NAMES,
    EXIT_MODES,
    PREDICTIONS_DIR,
    STATE_PATH,
    TRADES_PATH,
    ProphetConfig,
    ProphetState,
)
from bot.prophet_calibration import summary_report


def _load_json(path: str) -> dict:
    try:
        with open(path, "r") as f:
            return json.load(f) or {}
    except Exception:
        return {}


async def api_prophet_state(request: web.Request) -> web.Response:
    state = _load_json(STATE_PATH)
    config = _load_json(CONFIG_PATH)
    return web.json_response({
        "state": state,
        "config": config,
        "feature_names": FEATURE_NAMES,
        "exit_modes": list(EXIT_MODES),
    })


async def api_prophet_config_update(request: web.Request) -> web.Response:
    body = await request.json()
    cfg = ProphetConfig.load()
    allowed = {f.name for f in ProphetConfig.__dataclass_fields__.values()}
    for k, v in (body or {}).items():
        if k in allowed:
            setattr(cfg, k, v)
    cfg.save()
    return web.json_response({"ok": True, "config": cfg.__dict__})


async def api_prophet_toggle(request: web.Request) -> web.Response:
    cfg = ProphetConfig.load()
    cfg.enabled = not cfg.enabled
    cfg.save()
    return web.json_response({"ok": True, "enabled": cfg.enabled})


async def api_prophet_to_live(request: web.Request) -> web.Response:
    cfg = ProphetConfig.load()
    cfg.paper_mode = False
    cfg.save()
    return web.json_response({"ok": True, "paper_mode": False})


async def api_prophet_to_paper(request: web.Request) -> web.Response:
    cfg = ProphetConfig.load()
    cfg.paper_mode = True
    cfg.save()
    return web.json_response({"ok": True, "paper_mode": True})


async def api_prophet_reset_counters(request: web.Request) -> web.Response:
    """Reset trade counters, PnL, bank, trades log and calibration stats."""
    state = _load_json(STATE_PATH)
    keep_keys = {
        "running", "paper_mode", "session_slug", "session_ts_start",
        "session_btc_open", "session_phase", "last_update_ts",
        "position_side", "position_qty", "position_avg_price",
        "position_opened_at", "pending_order_id", "pending_price",
        "pending_qty", "pending_token_id", "last_error",
    }
    new_state = {k: v for k, v in state.items() if k in keep_keys}
    # zero out numeric counters explicitly
    new_state["bank"] = 0.0
    new_state["pnl_today"] = 0.0
    new_state["pnl_total"] = 0.0
    new_state["trades_today"] = 0
    new_state["trades_this_session"] = 0
    new_state["wins_today"] = 0
    new_state["losses_today"] = 0
    new_state["brier_sum"] = 0.0
    new_state["brier_count"] = 0
    try:
        with open(STATE_PATH, "w") as f:
            json.dump(new_state, f, indent=2)
    except Exception as e:
        return web.json_response({"ok": False, "reason": f"state write failed: {e}"}, status=500)
    # truncate trades log
    try:
        with open(TRADES_PATH, "w") as f:
            json.dump([], f)
    except Exception as e:
        return web.json_response({"ok": False, "reason": f"trades write failed: {e}"}, status=500)
    return web.json_response({"ok": True})


async def api_prophet_predictions_tail(request: web.Request) -> web.Response:
    """Return the last N prediction records for the current session (for live chart)."""
    state = _load_json(STATE_PATH)
    slug = state.get("session_slug")
    if not slug:
        return web.json_response({"ok": False, "reason": "no active session", "predictions": []})
    path = os.path.join(PREDICTIONS_DIR, f"{slug}.jsonl")
    if not os.path.exists(path):
        return web.json_response({"ok": True, "slug": slug, "predictions": []})
    try:
        n = int(request.query.get("n", "360"))
    except (TypeError, ValueError):
        n = 360
    records = []
    try:
        with open(path, "r") as f:
            lines = f.readlines()
            for line in lines[-n:]:
                line = line.strip()
                if not line:
                    continue
                try:
                    records.append(json.loads(line))
                except ValueError:
                    continue
    except Exception as e:
        return web.json_response({"ok": False, "reason": str(e), "predictions": []})
    return web.json_response({"ok": True, "slug": slug, "predictions": records})


async def api_prophet_trades(request: web.Request) -> web.Response:
    """Return recent trades (entry / exit / settle records), newest first."""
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


async def api_prophet_calibration(request: web.Request) -> web.Response:
    try:
        limit = int(request.query.get("limit", "30"))
    except (TypeError, ValueError):
        limit = 30
    report = summary_report(
        sessions_dir="data/sessions",
        predictions_dir=PREDICTIONS_DIR,
        slug_filter="btc-updown-5m-",
        limit=limit,
        feature_names=FEATURE_NAMES,
    )
    return web.json_response(report)


def attach_prophet_routes(app: web.Application, prophet_bot=None) -> None:
    app.router.add_get("/api/prophet/btc/m5/state", api_prophet_state)
    app.router.add_post("/api/prophet/btc/m5/config", api_prophet_config_update)
    app.router.add_post("/api/prophet/btc/m5/toggle", api_prophet_toggle)
    app.router.add_post("/api/prophet/btc/m5/live", api_prophet_to_live)
    app.router.add_post("/api/prophet/btc/m5/paper", api_prophet_to_paper)
    app.router.add_get("/api/prophet/btc/m5/predictions", api_prophet_predictions_tail)
    app.router.add_get("/api/prophet/btc/m5/trades", api_prophet_trades)
    app.router.add_get("/api/prophet/btc/m5/calibration", api_prophet_calibration)
    app.router.add_post("/api/prophet/btc/m5/reset_counters", api_prophet_reset_counters)
