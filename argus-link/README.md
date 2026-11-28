# ARGUS link

Red Ridge internal. Connects the drone search demo to a local ARGUS so that a find goes through ARGUS's command layer: ARGUS opens a track, assesses the find, proposes a tasking, a person approves it, and ARGUS releases the command to the fleet.

ARGUS stays our asset. None of its code is copied here. `argus_isolated.py` runs inside ARGUS and uses its Python API, so this folder stays on our side and is not part of anything handed to a customer. What a customer's side would hold is only the bridge's view: an authenticated API.

## Run it

```
ALFRED_DIR=/path/to/ALFRED_AGENT node argus-link/bridge.mjs
```

Then open http://localhost:8780/. Needs Node 22+ and an ARGUS checkout that has the approval bridge and the search profile. Those are in [ALFRED_AGENT pull request 14](https://github.com/tylerxmart32-afk/ALFRED_AGENT/pull/14) (branch `claude/argus-search-profile`). Until it is merged, point `ALFRED_DIR` at a checkout of that branch; the bridge says so and stops if the checkout does not have them. After the merge the default, `~/ALFRED_AGENT`, works.

| Setting | Default | What it does |
|---|---|---|
| `ALFRED_DIR` | `~/ALFRED_AGENT` | The ARGUS code to run |
| `ALFRED_PYTHON` | `<ALFRED_DIR>/.venv/bin/python`, then `~/ALFRED_AGENT/.venv/bin/python` | Its interpreter |
| `LINK_PORT`, `ARGUS_PORT` | 8780, 8775 | Ports, both on 127.0.0.1 |
| `LINK_AI` | off | `1` lets ARGUS call the model to assess the find (see below) |
| `LINK_NAME`, `LINK_TAG` | `ARGUS`, `ARGUS, local instance` | What the command layer is called on the page |

The page shows a **Command link** panel when it is served this way. Opened anywhere else, including the published demo, the link code does not run and nothing is sent.

The page source never names ARGUS; the bridge tells the page what to call the command layer. For a run or recording a customer will see:

```
LINK_NAME="the command layer" LINK_TAG="Red Ridge AI" node argus-link/bridge.mjs
```

## What happens

```
browser page  <->  bridge.mjs  <->  ARGUS (separate process)
```

1. The bridge starts an isolated ARGUS with its search profile on, logs in with a badge as a commander, and opens ARGUS's event stream.
2. The page reports the fleet (position and status of each drone) once a second. Each drone is registered in ARGUS as a search device that can also hold overwatch.
3. A drone finds the person. With the link up, that drone stops on the find and keeps reporting it, and the bridge posts the detection to ARGUS's intake with the mission and what is known about the missing person. ARGUS opens a track and recognises it as a search find.
4. ARGUS's own search policy picks the nearest available drone that can hold overwatch (the one that made the find) and raises an approval request on its stream.
5. ARGUS assesses the find and sends the result on the same stream: how likely this is the missing person, how urgent, and what to consider next. The page shows it on the approval card. It is advice; nothing acts on it.
6. **Approve**: the decision goes back to ARGUS on its stream, ARGUS records it and releases the command; the drone holds overwatch and the other drones take over its ground. **Deny**, or no answer within two minutes: nothing is released and the drone resumes the search.
7. ARGUS's audit log records each request and decision.

## The find assessment

Off by default: with no model key ARGUS still reports the find and proposes the hold, and the card says no assessment is available.

`LINK_AI=1` turns it on. The bridge then reads one value, `ANTHROPIC_API_KEY`, from `~/shield-instant-translator/.env` (or the file named by `LINK_AI_ENV`) and hands it to the isolated ARGUS in its environment. It is never printed and never written anywhere. `LINK_AI_MODEL` overrides the model ARGUS uses.

One model call per find. ARGUS sends the detection (class, confidence, position, how long it has been watched) and what the search team reported, and gets back a likelihood, an urgency, a short summary and up to three suggested next steps. A cut-off, declined or malformed answer is shown as unavailable, never as a guess.

## Isolation

ARGUS runs on a machine where the live bots share its checkout, so the instance started here is walled off:

- **No real credentials.** ARGUS's `.env` is never loaded, and the process gets a clean environment with only what the bridge passes. With `LINK_AI=1` that includes the one model key, and nothing else.
- **Throwaway keys.** The intake key, link key, signing secret and badge PIN are generated per run and exist only in the bridge and the ARGUS child.
- **Scratch state.** `HOME` and ARGUS's approvals folder point at a temp folder, so its approval log, pending requests and usage file never touch the real `~/.alfred`.
- **Local only.** Both the bridge and ARGUS bind to 127.0.0.1.
- **No alerts.** There is no Telegram or SMS credential, and ARGUS's TAK publishing is never started.

## What is ARGUS and what is added here

ARGUS's own: the authenticated intake, the track correlator, the fleet registry, the tasking engine, the search profile (what counts as a find, the hold-overwatch policy, the find assessment), the approval engine with expiry and audit log, badge login, and the event stream that carries tracks, approval requests, decisions, expiries and assessments.

Added by `argus_isolated.py`, because a deployment supplies them and ARGUS does not take them over HTTP:

- a route to register and update the fleet, with each drone's capabilities;
- the device driver that hands a released command to the bridge;
- a read-only state route for the end-to-end check.

An earlier version of this link also had to supply the search policy, an approval channel, an expiry timer and the intake mount. Those are now in ARGUS (pull request 14), found while wiring this.

## Check

`link-check.mjs` starts everything and drives the real page in a headless browser, checking the page and ARGUS at each step: refusals without keys, the track, the proposal from ARGUS's own policy, the assessment, approve and deny over ARGUS's stream, the audit log, and that the real approval state on the machine is unchanged.

```
npm i playwright && npx playwright install chromium && node argus-link/link-check.mjs
```

- `LINK_CHECK_EXPIRY=1` also leaves a request unanswered and checks that ARGUS expires it and the drone resumes (adds about two minutes).
- `LINK_AI=1` checks a real model answer on the card and that the find cost exactly one model call.

Last runs against pull request 14: 18 of 18 with expiry, and 18 of 18 with the model.

## Still open in ARGUS

Listed in pull request 14. The ones that matter for this link:

- Nothing in ARGUS registers fleet devices or drivers for a real deployment; this link does it for its simulated drones.
- Device ids on intake are not authenticated.
- An approved command fires on the position it was proposed with, up to two minutes earlier.
- Stale tracks are dropped only when something new arrives.

## Limits

- The drones are simulated; ARGUS is real but isolated, with no TAK map output and no real officers.
- One policy, one device type. The link uses ARGUS internals for the fleet and the driver, so it has to follow ARGUS when those change.
- ARGUS sees wall-clock time while the simulation runs in fast-forward.
- The finding drone always wins the proposal because it is closest. A second drone confirming the find, which is what would make it a fused two-sensor track and trigger a second assessment, is not built.
- The assessment reasons from a thin detection and a two-line description of the missing person. It is a demonstration of the mechanism, not a validated triage tool.
