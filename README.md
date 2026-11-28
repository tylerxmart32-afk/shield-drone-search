# Shield Drone Search

Simulated multi-drone search demo: the mission brain for search-and-rescue drone search, built by Red Ridge AI as a concept demo for Shield Connection.

- **Live demo (private artifact):** https://claude.ai/artifact/VVRRNv2e4KjyyLEdG83hqd
- **Demo recording:** `shield-drone-search-demo.mp4` (49 s, includes a drone drop-out)
- **Command-link recording, internal:** `shield-drone-search-argus-link.mp4` (61 s, the demo wired to a local ARGUS, named on screen, with its assessment of the find)
- **Command-link recording, customer-facing:** `shield-drone-search-command-layer.mp4` (60 s, the same flow with the command layer shown as Red Ridge AI and never named)
- **Demo Guide** (talk track, simulated vs real, Q&A): https://claude.ai/artifact/5WQ8ayenqqSpT4j5knyGCd
- **Build Spec** (positioning, phase 2, deal guardrails): https://claude.ai/artifact/MsgbU3WXA5rKFL9ty7X29G

## What it does

Single self-contained `index.html`, no backend:

- **Search area** from a pin and radius, a drawn polygon, or a photo (EXIF GPS parsed in the browser).
- **Mission planner.** The area is cut into rows one camera swath apart (`2 * altitude * tan(35 deg) * 0.75`), then into side-by-side strips, one per drone. Each drone gets a serpentine route with distance and time.
- **Time estimates calibrated to autopilot firmware.** When the area will be fully searched and when every drone will be back on the ground. For the default scenario: about 04:23 and 06:45 after launch.
- **Simulation** at 10x or 30x: drones climb, sweep and slow into corners by the same timing model; searched ground shades in; live fleet cards and an activity log.
- **Fleet re-tasking.** Take any drone offline mid-search and the remaining ground is re-split among the survivors, each re-routed from where it is.
- **Detection and handoff.** A simulated person sits at a fixed spot; whichever drone's coverage reaches it raises the alert, and "Notify nearest unit" hands off to dispatch.
- **MAVLink export.** Real QGC WPL 110 mission files per drone (takeoff, pattern, return to launch) that load in ArduPilot Mission Planner and QGroundControl.

## How coverage and re-tasking work

Each row tracks its ground and how much of it is still unsearched. Flying a pass clears the ground within camera reach of it (half a swath, which is less than the real footprint half-width). "Area searched" is searched ground divided by total ground.

Planning and re-planning use the same function. It takes the unsearched ground and splits it into equal-width strips:

- A strip is never narrower than one swath, so a small area uses fewer drones than are available.
- Every pass stays inside the core of its strip, which stops short of each shared boundary. Two drones' passes on a row are therefore at least a quarter swath less 2.5 m apart, and a full swath apart whenever strips are at least two swaths wide.
- Ground in the buffer beside a boundary is searched from the nearest pass end: the pass that already ends at the core edge, else the neighbour's pass extended to the boundary, else a short pass on the boundary.

When a drone drops out, the coordinator re-runs that split over whatever ground is still open and gives each strip to the nearest remaining drone. It lives on the ground, not in the drones: they only need to accept a mission and report position.

## Command link (ARGUS)

Red Ridge internal. `argus-link/` connects the demo to a local, isolated ARGUS, our command layer, without copying any ARGUS code. With the link up:

1. A drone finds the person, stops on the find and keeps reporting it. ARGUS opens a track and recognises it as a search find.
2. ARGUS's search policy proposes that drone hold overwatch, and asks for approval on its own event stream.
3. ARGUS assesses the find (how likely it is the missing person, how urgent, what to consider next) and the page shows that on the approval card. It is advice; nothing acts on it. This step calls a model and is off unless the link is started with `LINK_AI=1`.
4. Approve, and ARGUS releases the command: the drone holds and the others take over its ground. Deny, or leave it unanswered for two minutes, and the drone resumes the search.
5. ARGUS's audit log records every request and decision.

Run `node argus-link/bridge.mjs` and open http://localhost:8780/. It needs an ARGUS checkout with the approval bridge and search profile ([ALFRED_AGENT pull request 14](https://github.com/tylerxmart32-afk/ALFRED_AGENT/pull/14)); until that is merged, set `ALFRED_DIR` to a checkout of its branch. The published page never runs the link code, and its source never names ARGUS: the bridge supplies the on-screen name, so a customer-facing run can show it as Red Ridge AI's command layer. Details, isolation guarantees and the end-to-end check are in `argus-link/README.md`.

## Timing model

Fitted to ArduCopter SITL flight logs by `sitl-proof/calibrate.py` and stored in `sitl-proof/timing.json`:

| Part | Model |
| --- | --- |
| A leg | length / 10.27 m/s + 3.29 s |
| Takeoff | 8.0 s + 0.398 s per metre of altitude |
| Return and land | the return leg + 28.6 s + 0.661 s per metre of altitude |

The fit used 165 legs from nine flights: the default area with three drones at 40, 80 and 120 m. The logs determine the 3.29 s per-leg overhead but cannot split it into acceleration and pause, so it is kept as one number.

`sitl-proof/validate.py` compares the demo's own estimates with six flights the model never saw (a 500 m circle with four drones at 60 m, and an L-shape with two drones at 100 m):

| | Search-pattern time | Takeoff to landing |
| --- | --- | --- |
| Worst error on the nine fitted flights | 1.7% | 0.6% |
| Worst error on the six held-out flights | 3.2% | 1.2% |

Before calibration the demo assumed a constant 12 m/s and nothing else, and quoted about 2.5 min for a pattern the firmware flew in 3.4 to 3.7.

## Checks

`checks/planner-check.mjs` drives the real page in a headless browser:

- **Plans.** 75 configurations (circles, an L-shape, a thin wedge; 1 to 5 drones; 40, 80 and 120 m). No unsearched ground out of camera reach of a pass, no overlapping passes. Smallest gap between two drones' passes on a row: 30 m.
- **Stress.** Seeded random searches with random drones lost at random moments, and half the time the finding drone leaving the search to hold on the find, stepped deterministically so any failure can be replayed. The same properties are checked after every re-plan, and every search must end fully searched with the person found. Two seeds, 1,900 searches, 2,694 drones lost and 725 drones holding on a find: no failures. Smallest same-row gap after a re-plan: 23 m.
- **End to end.** Three real-time runs through the actual buttons, two of them losing drones.

The stress test replaced a handful of real-time runs after one of them failed once and then passed. It found two real defects, both fixed: a re-routed drone could start a pass a fraction of a metre off its row and never get credit for the ground, and two drones' passes could end up 1 m apart after a re-plan.

```
npm i playwright && npx playwright install chromium
node checks/planner-check.mjs            # default seed, 400 searches
node checks/planner-check.mjs 7 1500     # another seed, more searches
```

## SITL proof

Mission files exported by the demo were flown on ArduCopter SITL: real ArduPilot firmware built from source, simulated aircraft, one instance per drone in parallel. Fifteen flights across five scenarios, all of which accepted the upload, armed, flew every waypoint, returned to launch, landed and disarmed.

The default scenario (`sitl-proof/uas-*.waypoints`, 80 m):

![planned vs flown](sitl-proof/sitl-proof.png)

| Drone | Pattern length | Pattern time (sim) | Takeoff to landing (sim) | Cross-track error, median / max |
| --- | --- | --- | --- | --- |
| UAS-1 | 1.62 km | 3.4 min | 6.5 min | 0.11 m / 1.33 m |
| UAS-2 | 1.78 km | 3.7 min | 6.8 min | 0.15 m / 1.08 m |
| UAS-3 | 1.62 km | 3.4 min | 6.5 min | 0.12 m / 1.31 m |

`sitl-proof/calibration/` holds the 40 m and 120 m flights and `sitl-proof/holdout/` the two validation scenarios.

Reproduce: build SITL (`./waf configure --board sitl && ./waf copter`, needs Python 3.10+), then with `pymavlink`, `matplotlib` and `numpy` installed:

```
ARDUPILOT_DIR=/path/to/ardupilot python sitl-proof/fly_swarm.py [missions_dir]
python sitl-proof/plot_proof.py
python sitl-proof/calibrate.py
python sitl-proof/validate.py
```

## Known limits

- **Re-tasking has only run in the browser.** It has not been flown on SITL: that needs the coordinator to read live positions from the autopilots and push new missions mid-flight.
- **The timing is the simulator's.** It matches ArduCopter SITL at default settings with no wind. A real airframe, a different speed setting or weather will differ until measured the same way. Drones launch at their first waypoint, so there is no transit from a staging point, and a re-routed drone's new route is timed from a standstill.
- **Separation is planned, not enforced.** Passes are kept apart on each row, but nothing checks where drones are in time, repositioning legs can cross another drone's strip after a re-plan, and all drones fly one altitude. Separate SITL instances cannot collide, so the SITL flights prove the missions are flyable, not that the fleet is deconflicted.
- **Strips are equal width, not equal workload.** In the L-shape validation scenario one drone's pattern took 397 s and the other's 143 s.
- **Simulated world.** No wind, no GPS error, no battery model, no real detection. The terrain is synthetic.
- **The command link is local only.** It runs against an isolated ARGUS with no TAK map output and no real officers. The find assessment reasons from a thin simulated detection and a two-line description of the missing person: it shows the mechanism and is not a validated triage tool.

## Phase 2 (gated on paid pilot / LOI)

1. **Coordinator on SITL.** Run the re-tasking loop against live SITL telemetry and prove a mid-flight drop-out there.
2. **Real fleets.** DJI Cloud API / FlightHub 2 and Skydio mission ingest; agencies fly their own aircraft under their own Part 107 pilots (we never own or operate hardware).
3. **Real detection.** RF-DETR + supervision (Apache-licensed; no AGPL/Ultralytics) on thermal and RGB feeds.
4. **Dispatch integration.** Planner and alerts exposed as an API Shield Connection's app calls.
5. **CJIS posture.** GovCloud-class hosting, audit logging, access control; costs start only here.

## Run locally

`index.html` is page content without a document skeleton, because the artifact host adds one when it publishes. To view it locally, serve it wrapped in a minimal `<!doctype html>` page, the way `checks/planner-check.mjs` does.
