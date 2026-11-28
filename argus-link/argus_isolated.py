"""Run an isolated ARGUS instance with a search fleet attached.

Red Ridge internal. This file runs INSIDE ARGUS (ARGUS's own Python environment) and uses ARGUS's
Python API, so it stays on our side of the fence and is never shipped with the search planner.

ARGUS does the work: it takes the detections on its own intake, decides what is a search find,
proposes the overwatch hold, puts the approval on its own stream, applies the commander's decision
and triages the find. This file adds only the two things a deployment supplies and ARGUS does not
expose over HTTP on purpose:

  - the fleet: which devices exist and what they can do (capabilities ``search`` and ``overwatch``);
  - the device driver: what happens when ARGUS releases a command to one of them.

Isolation, all enforced by the launcher (bridge.mjs) and by this file:
  - ARGUS's .env is never loaded: dotenv is turned into a no-op before ARGUS is imported.
  - The process gets only the environment the launcher passes, with HOME and ARGUS_APPROVALS_DIR
    pointing at a scratch folder, so nothing touches the real ~/.alfred.
  - It binds to 127.0.0.1 only.

Usage (normally via bridge.mjs):
    PYTHONPATH=/path/to/ALFRED_AGENT python argus_isolated.py --port 8775
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import threading
import time
from pathlib import Path

import dotenv

dotenv.load_dotenv = lambda *a, **k: False   # type: ignore[assignment]
dotenv.find_dotenv = lambda *a, **k: ""      # type: ignore[assignment]

import uvicorn  # noqa: E402
from fastapi import APIRouter, Header, HTTPException  # noqa: E402
from pydantic import BaseModel, Field  # noqa: E402

from alfred.argus.standalone import app  # noqa: E402  (the ARGUS app, as shipped)
from alfred.hivemind.fleet import DeviceStatus, FleetRegistry  # noqa: E402
from alfred.hivemind.service import HivemindService  # noqa: E402
from alfred.hivemind.tasking import TaskingEngine  # noqa: E402

# Nothing here may create the ApprovalEngine at import time: ARGUS gives itself its own approvals
# folder at startup, and that has to happen before the engine exists.

_LINK_KEY = os.getenv("SHIELD_LINK_KEY", "")
DEVICE_TYPE = "uas"
CAPABILITIES = {"thermal", "search", "overwatch"}

# ── released commands, for the bridge to carry to the fleet ──────────────────

_events: list[dict] = []
_events_lock = threading.Lock()


def _emit(kind: str, **data) -> None:
    with _events_lock:
        _events.append({"seq": len(_events) + 1, "type": kind, "at": time.time(), **data})


def _driver(device, cmd) -> None:
    """ARGUS calls this once a tasking command has been approved."""
    FleetRegistry.get().set_status(device.device_id, DeviceStatus.BUSY, task_id=cmd.command_id)
    _emit("tasking.fired", device_id=device.device_id, action=cmd.action, params=cmd.params,
          command_id=cmd.command_id, track_id=cmd.track_id)


TaskingEngine.get().register_driver(DEVICE_TYPE, _driver)

# ── link routes ──────────────────────────────────────────────────────────────

router = APIRouter(prefix="/api/link", tags=["search-link"])


def _auth(authorization: str) -> None:
    if not _LINK_KEY:
        raise HTTPException(status_code=503, detail="Link auth is not configured (set SHIELD_LINK_KEY)")
    if not hmac.compare_digest(authorization, f"Bearer {_LINK_KEY}"):
        raise HTTPException(status_code=401, detail="Invalid link key")


class DeviceIn(BaseModel):
    device_id: str = Field(..., min_length=1, max_length=64)
    lat: float = Field(..., ge=-90.0, le=90.0)
    lon: float = Field(..., ge=-180.0, le=180.0)
    altitude_m: float | None = None
    heading_deg: float | None = Field(None, ge=0.0, le=360.0)
    status: DeviceStatus = DeviceStatus.AVAILABLE


class FleetIn(BaseModel):
    devices: list[DeviceIn] = Field(..., min_length=1, max_length=32)


@router.post("/fleet", status_code=202)
async def post_fleet(body: FleetIn, authorization: str = Header(default="")) -> dict:
    _auth(authorization)
    fleet = FleetRegistry.get()
    for d in body.devices:
        fleet.register(d.device_id, DEVICE_TYPE, capabilities=CAPABILITIES, range_m=400.0)
        fleet.heartbeat(d.device_id, lat=d.lat, lon=d.lon, altitude_m=d.altitude_m,
                        heading_deg=d.heading_deg, status=d.status)
    return {"devices": len(body.devices)}


@router.get("/events")
async def get_events(after: int = 0, authorization: str = Header(default="")) -> dict:
    _auth(authorization)
    with _events_lock:
        return {"events": [e for e in _events if e["seq"] > after]}


def _usage() -> dict:
    """Token totals ARGUS recorded for its model calls (its usage file, in the scratch HOME)."""
    try:
        data = json.loads((Path.home() / ".alfred" / "credit_usage.json").read_text())
    except (OSError, ValueError):
        return {"input_tokens": 0, "output_tokens": 0}
    return {"input_tokens": data.get("total_input_tokens", 0), "output_tokens": data.get("total_output_tokens", 0)}


@router.get("/state")
async def get_state(authorization: str = Header(default="")) -> dict:
    """What ARGUS holds right now. Read-only, for the end-to-end check."""
    _auth(authorization)
    from alfred.approvals.engine import ApprovalEngine
    from alfred.argus import search_triage

    engine = ApprovalEngine.get()
    with search_triage._calls_lock:
        triage_calls = len(search_triage._calls)
    return {
        "fleet": [d.to_dict() for d in FleetRegistry.get().all_devices()],
        "tracks": [t.to_dict() for t in HivemindService.get().active_tracks()],
        "pending_approvals": [r.to_dict() for r in engine.list_pending()],
        "approval_stats": engine.get_stats(),
        "policies": [p.name for p in TaskingEngine.get().policies()],
        "triage": {"calls_last_minute": triage_calls, "usage": _usage()},
    }


app.include_router(router)

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8775)
    args = ap.parse_args()
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
