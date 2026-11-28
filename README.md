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

## Phase 2 (gated on paid pilot / LOI)

1. **SITL proof** — fly exported missions on ArduPilot SITL (real autopilot firmware, simulated aircraft, $0), watched from ADOS Mission Control / Mission Planner
2. **Real fleets** — DJI Cloud API / FlightHub 2 and Skydio mission ingest; agencies fly their own aircraft under their own Part 107 pilots (we never own/operate hardware)
3. **Real detection** — RF-DETR + supervision (Apache-licensed; no AGPL/Ultralytics) on thermal + RGB feeds, trained/evaled on VisDrone + HERIDAL-class datasets
4. **Dispatch integration** — planner + alerts exposed as an API Shield Connection's app calls
5. **CJIS posture** — GovCloud-class hosting, audit logging, access control; costs start only here

## Run locally

Open `index.html` in a browser (it is published wrapped in a standard HTML skeleton). `rec/` scripting for the demo recording lives in session scratch, not this repo.
