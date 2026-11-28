# Shield Drone Search

Simulated multi-drone search demo: the mission brain for search-and-rescue drone search, built by Red Ridge AI as a concept demo for Shield Connection.

- **Live demo (private artifact):** https://claude.ai/artifact/VVRRNv2e4KjyyLEdG83hqd
- **Demo recording:** `shield-drone-search-demo.mp4` (35 s, includes a drone drop-out)
- **Demo Guide** (talk track, simulated vs real, Q&A): https://claude.ai/artifact/5WQ8ayenqqSpT4j5knyGCd
- **Build Spec** (positioning, phase 2, deal guardrails): https://claude.ai/artifact/MsgbU3WXA5rKFL9ty7X29G

## What it does

Single self-contained `index.html`, no backend:

- **Search area** from a pin and radius, a drawn polygon, or a photo (EXIF GPS parsed in the browser).
- **Mission planner.** The area is cut into rows one camera swath apart (`2 * altitude * tan(35 deg) * 0.75`), then into side-by-side strips, one per drone. Each drone gets a serpentine route with distance and ETA.
- **Simulation** at 10x or 30x: animated sweep, searched ground shading in, live fleet cards, an activity log.
- **Fleet re-tasking.** Take any drone offline mid-search and the remaining ground is re-split among the survivors, each re-routed from where it is.
- **Detection and handoff.** A simulated person sits at a fixed spot; whichever drone's coverage reaches it raises the alert, and "Notify nearest unit" hands off to dispatch.
- **MAVLink export.** Real QGC WPL 110 mission files per drone (takeoff, pattern, return to launch) that load in ArduPilot Mission Planner and QGroundControl.

## How coverage and re-tasking work

Each row tracks its ground and how much of it is still unsearched. Flying a pass clears the ground within camera reach of it (half a swath, which is less than the real footprint half-width). "Area searched" is searched ground divided by total ground.

Planning and re-planning use the same function. It takes the unsearched ground, splits it into equal-width strips, and gives each drone the passes in its strip:

- Where a stretch of ground is cut by a strip boundary, both passes stop short of the boundary, so neighbouring drones never fly the same line.
- An end piece no longer than camera reach gets no pass of its own; the neighbouring pass runs to the boundary and covers it.

When a drone drops out, the coordinator re-runs that split over whatever ground is still open, with the surviving drones ordered left to right by current position. It lives on the ground, not in the drones: they only need to accept a mission and report position.

## Checks

`checks/planner-check.mjs` drives the real page in a headless browser:

- 75 planner configurations (circles, an L-shape, a thin wedge; 1 to 5 drones; 40, 80 and 120 m altitude): no unsearched ground left out of camera reach of a pass, and no two drones with overlapping passes on a row.
- Six full runs, including losing the middle drone, an edge drone, and two of five drones: every run ends with all ground searched and the person found.

Last run: 7 of 7 passed. Across those configurations the smallest gap between two drones' passes on a shared row is 30 m.

```
npm i playwright && npx playwright install chromium && node checks/planner-check.mjs
```

## SITL proof

The three mission files the demo exports for its default scenario (`sitl-proof/uas-*.waypoints`) were flown on ArduCopter SITL: real ArduPilot firmware built from source, simulated aircraft, three instances in parallel. Re-flown on 2026-11-28 after the planner rework.

![planned vs flown](sitl-proof/sitl-proof.png)

| Drone | Pattern length | Pattern time (sim) | Takeoff to landing (sim) | Cross-track error, median / max |
| --- | --- | --- | --- | --- |
| UAS-1 | 1.62 km | 3.9 min | 6.5 min | 0.11 m / 1.33 m |
| UAS-2 | 1.78 km | 4.2 min | 6.8 min | 0.15 m / 1.08 m |
| UAS-3 | 1.62 km | 3.9 min | 6.5 min | 0.12 m / 1.31 m |

All three accepted the upload, armed, flew every waypoint, returned to launch, landed and disarmed.

Reproduce: build SITL (`./waf configure --board sitl && ./waf copter`, needs Python 3.10+), then `ARDUPILOT_DIR=/path/to/ardupilot python sitl-proof/fly_swarm.py && python sitl-proof/plot_proof.py` (needs `pymavlink`, `matplotlib`).

## Known limits

- **Re-tasking has only run in the browser.** It has not been flown on SITL: that needs the coordinator to read live positions from the autopilots and push new missions mid-flight.
- **ETAs are optimistic.** The demo assumes a constant 12 m/s with no takeoff, corner stops or landing. Firmware at default settings took 3.9 to 4.2 min for patterns the demo estimates at about 2.5, and 6.5 to 6.8 min takeoff to landing.
- **Separation is planned, not enforced.** Passes are kept apart on each row, but nothing checks where drones are in time, repositioning legs can cross another drone's strip after a re-plan, and all drones fly one altitude. Separate SITL instances cannot collide, so the SITL run proves the missions are flyable, not that the fleet is deconflicted.
- **Strips are equal width, not equal workload.** After a re-plan one survivor can end up with noticeably more to fly than another.
- **Simulated world.** No wind, no GPS error, no battery model, no real detection. The terrain is synthetic.

## Phase 2 (gated on paid pilot / LOI)

1. **Coordinator on SITL.** Run the re-tasking loop against live SITL telemetry and prove a mid-flight drop-out there.
2. **Real fleets.** DJI Cloud API / FlightHub 2 and Skydio mission ingest; agencies fly their own aircraft under their own Part 107 pilots (we never own or operate hardware).
3. **Real detection.** RF-DETR + supervision (Apache-licensed; no AGPL/Ultralytics) on thermal and RGB feeds.
4. **Dispatch integration.** Planner and alerts exposed as an API Shield Connection's app calls.
5. **CJIS posture.** GovCloud-class hosting, audit logging, access control; costs start only here.

## Run locally

`index.html` is page content without a document skeleton, because the artifact host adds one when it publishes. To view it locally, serve it wrapped in a minimal `<!doctype html>` page, the way `checks/planner-check.mjs` does.
