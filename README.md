# Shield Drone Search

Simulated multi-drone search demo — the AI mission brain for SAR/LE drone search, built by Red Ridge AI as a concept demo for Shield Connection.

- **Live demo (private artifact):** https://claude.ai/artifact/VVRRNv2e4KjyyLEdG83hqd
- **Demo recording:** `shield-drone-search-demo.mp4` (21 s)
- **Demo Guide** (talk track, simulated-vs-real, Q&A): https://claude.ai/artifact/5WQ8ayenqqSpT4j5knyGCd
- **Build Spec** (positioning, phase 2, deal guardrails): https://claude.ai/artifact/MsgbU3WXA5rKFL9ty7X29G

## What it does

Single self-contained `index.html`, no backend:

- Search area from pin + radius, drawn polygon, or photo (EXIF GPS parsed in-browser)
- Mission planner: boundary split into N per-drone strips, serpentine passes spaced by camera swath (`2 · alt · tan(35°) · 0.75`), per-drone distance/ETA, foot-search ROI comparison
- 30× simulation: animated sweep, coverage shading, % searched, scripted thermal detection → "Notify nearest unit" dispatch handoff
- **MAVLink export:** real QGC WPL 110 mission files per drone (takeoff → pattern → RTL) that load in ArduPilot Mission Planner / QGroundControl

Everything proprietary is the planner; the page reveals no secrets.

## SITL proof (done 2026-11-28)

The three mission files the demo exports for its default scenario (`sitl-proof/uas-*.waypoints`) were flown on ArduCopter SITL: real ArduPilot firmware built from source, simulated aircraft, three instances in parallel.

![planned vs flown](sitl-proof/sitl-proof.png)

| Drone | Pattern length | Pattern time (sim) | Takeoff to landing (sim) | Cross-track error, median / max |
| --- | --- | --- | --- | --- |
| UAS-1 | 1.62 km | 3.9 min | 6.5 min | 0.20 m / 1.18 m |
| UAS-2 | 1.78 km | 4.2 min | 6.8 min | 0.20 m / 1.11 m |
| UAS-3 | 1.68 km | 4.0 min | 6.6 min | 0.20 m / 1.14 m |

All three accepted the upload, armed, flew every waypoint, returned to launch, landed and disarmed.

What the proof changed and exposed:

- **Fixed:** neighbouring drones originally flew their turn-around legs along the same strip boundary at the same altitude. The planner now insets each drone's legs from shared boundaries by up to half a swath, so adjacent drones stay a full swath apart while the camera footprint still reaches the boundary.
- **Open:** the demo's ETA assumes a constant 12 m/s with no takeoff, corner stops or landing. Real firmware at default settings (10 m/s, stop at each waypoint) took about 4 min for a pattern the demo quotes at 3, and about 6.5 min door to door. The demo's ETA and its "swarm does it in N minutes" line are optimistic until calibrated.
- **Not covered:** separate SITL instances cannot collide and share no airspace model, so this proves the missions are flyable, not that the swarm is deconflicted. No wind, no real GPS error, no detection.

Reproduce: build SITL (`./waf configure --board sitl && ./waf copter`, needs Python 3.10+), then `ARDUPILOT_DIR=/path/to/ardupilot python sitl-proof/fly_swarm.py && python sitl-proof/plot_proof.py` (needs `pymavlink`, `matplotlib`).

## Phase 2 (gated on paid pilot / LOI)

1. **SITL proof** — done, see above. Next step on this track: watch it live from ADOS Mission Control / Mission Planner
2. **Real fleets** — DJI Cloud API / FlightHub 2 and Skydio mission ingest; agencies fly their own aircraft under their own Part 107 pilots (we never own/operate hardware)
3. **Real detection** — RF-DETR + supervision (Apache-licensed; no AGPL/Ultralytics) on thermal + RGB feeds, trained/evaled on VisDrone + HERIDAL-class datasets
4. **Dispatch integration** — planner + alerts exposed as an API Shield Connection's app calls
5. **CJIS posture** — GovCloud-class hosting, audit logging, access control; costs start only here

## Run locally

Open `index.html` in a browser (it is published wrapped in a standard HTML skeleton). `rec/` scripting for the demo recording lives in session scratch, not this repo.
