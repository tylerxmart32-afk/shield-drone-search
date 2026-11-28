"""Run an isolated ARGUS instance with the search link mounted on it.

Red Ridge internal. This file runs INSIDE ARGUS (ARGUS's own Python environment) and uses ARGUS's
Python API, so it stays on our side of the fence and is never shipped with the search planner.

It starts the unmodified ARGUS standalone app and adds what a search fleet needs that ARGUS does not
expose over HTTP: fleet registration, an approval channel, and a device driver. Nothing in the ARGUS
repo is changed.

Isolation, all enforced by the launcher (bridge.mjs) and by this file:
  - ARGUS's .env is never loaded: dotenv is turned into a no-op before ARGUS is imported.
  - The process gets only the environment the launcher passes, with HOME pointing at a scratch
    folder, so ARGUS's state (approval audit log, pending requests) never touches the real ~/.alfred.
  - It binds to 127.0.0.1 only.

Usage (normally via bridge.mjs):
    PYTHONPATH=/path/to/ALFRED_AGENT python argus_isolated.py --port 8775
"""
from __future__ import annotations

import argparse
import hmac
import os
import threading
import time

import dotenv

dotenv.load_dotenv = lambda *a, **k: False   # type: ignore[assignment]
dotenv.find_dotenv = lambda *a, **k: ""      # type: ignore[assignment]

import uvicorn  # noqa: E402
from fastapi import APIRouter, Header, HTTPException  # noqa: E402
from pydantic import BaseModel, Field  # noqa: E402

from alfred.approvals.engine import ApprovalEngine  # noqa: E402
from alfred.approvals.models import Decision  # noqa: E402
from alfred.argus.standalone import app  # noqa: E402  (the unmodified ARGUS app)
from alfred.hivemind.fleet import DeviceStatus, FleetRegistry  # noqa: E402
from alfred.hivemind.service import HivemindService  # noqa: E402
from alfred.hivemind.tasking import Policy, TaskingEngine  # noqa: E402

_LINK_KEY = os.getenv("SHIELD_LINK_KEY", "")
DEVICE_TYPE = "uas"
CAPABILITIES = {"thermal", "overwatch"}

# ── event queue the bridge reads ─────────────────────────────────────────────

_events: list[dict] = []
_events_lock = threading.Lock()


def _emit(kind: str, **data) -> None:
    with _events_lock:
        _events.append({"seq": len(_events) + 1, "type": kind, "at": time.time(), **data})


# ── search policy: a person found on a search gets an overwatch proposal ─────


def _is_search_find(track) -> bool:
    last = track.last_observation
    return (
        track.class_name.lower() == "person"
        and last is not None
        and last.attributes.get("mission") == "sar"
    )


def _hold_command(track, device) -> tuple[str, dict]:
    return "hold_overwatch", {"lat": track.lat, "lon": track.lon, "track_id": track.track_id}


def _driver(device, cmd) -> None:
    """ARGUS calls this once a tasking command has been approved."""
    FleetRegistry.get().set_status(device.device_id, DeviceStatus.BUSY, task_id=cmd.command_id)
    _emit("tasking.fired", device_id=device.device_id, action=cmd.action, params=cmd.params,
          command_id=cmd.command_id, track_id=cmd.track_id)


def _approval_sender(req) -> None:
    """ARGUS's ApprovalEngine calls this for every new approval request."""
    _emit("approval.request", id=req.id, action=req.action, subject=req.subject,
          context=req.context, ttl_seconds=req.ttl_seconds, requested_by=req.requested_by)


_announced_resolved: set[str] = set()


def _expire_unanswered() -> None:
    """ARGUS expires unanswered requests only when something asks it to sweep; do that here."""
    while True:
        time.sleep(2)
        engine = ApprovalEngine.get()
        before = {r.id for r in engine.list_pending()}
        if before and engine.sweep_expired():
            for rid in before - {r.id for r in engine.list_pending()} - _announced_resolved:
                _announced_resolved.add(rid)
                _emit("approval.resolved", id=rid, decision="expired", officer="")


threading.Thread(target=_expire_unanswered, daemon=True).start()

TaskingEngine.get().add_policy(Policy(
    name="sar_hold_overwatch",
    match=_is_search_find,
    command_factory=_hold_command,
    required_capability="overwatch",
    max_distance_m=400.0,
    cooldown_s=600.0,
))
TaskingEngine.get().register_driver(DEVICE_TYPE, _driver)
ApprovalEngine.get().set_sender(_approval_sender)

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


class DecisionIn(BaseModel):
    decision: Decision
    officer: str = Field("", max_length=64)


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


@router.post("/approvals/{request_id}")
async def post_decision(request_id: str, body: DecisionIn, authorization: str = Header(default="")) -> dict:
    _auth(authorization)
    if body.decision not in (Decision.APPROVED, Decision.DENIED):
        raise HTTPException(status_code=422, detail="decision must be approved or denied")
    resp = ApprovalEngine.get().resolve(request_id, body.decision, officer_id=body.officer, officer_name=body.officer)
    if resp is None:
        raise HTTPException(status_code=404, detail="No pending request with that id (resolved or expired)")
    _announced_resolved.add(request_id)
    _emit("approval.resolved", id=request_id, decision=body.decision.value, officer=body.officer)
    return {"id": request_id, "decision": body.decision.value}


@router.get("/state")
async def get_state(authorization: str = Header(default="")) -> dict:
    _auth(authorization)
    engine = ApprovalEngine.get()
    return {
        "fleet": [d.to_dict() for d in FleetRegistry.get().all_devices()],
        "tracks": [t.to_dict() for t in HivemindService.get().active_tracks()],
        "pending_approvals": [r.to_dict() for r in engine.list_pending()],
        "approval_stats": engine.get_stats(),
        "policies": [p.name for p in TaskingEngine.get().policies()],
    }


app.include_router(router)

# ARGUS's standalone app only mounts its own ingest API when an optional Flock import succeeds, and
# that import currently fails (flock_client has no register_update_callback). Mount ARGUS's own,
# unmodified ingest router here so detections go through its real, authenticated endpoint.
import alfred.argus.standalone as _standalone  # noqa: E402

if not _standalone._FULL_STACK:
    from alfred.hivemind.ingest_api import router as _hivemind_router  # noqa: E402
    app.include_router(_hivemind_router)

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8775)
    args = ap.parse_args()
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
