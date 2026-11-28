# ARGUS link

Red Ridge internal. Connects the drone search demo to a local ARGUS so that a find goes through ARGUS's command layer: ARGUS opens a track, proposes a tasking, a person approves it, and ARGUS releases the command to the fleet.

ARGUS stays our asset. Nothing in the ARGUS repository is changed, and none of its code is copied here. `argus_isolated.py` runs inside ARGUS and uses its Python API, so this folder stays on our side and is not part of anything handed to a customer. What a customer's side would hold is only the bridge's view: an authenticated API.

## Run it

```
node argus-link/bridge.mjs
```

Then open http://localhost:8780/. Needs Node 22+, and the ALFRED_AGENT checkout with its `.venv` at `~/ALFRED_AGENT` (or set `ALFRED_DIR`). Ports: `LINK_PORT` (8780) and `ARGUS_PORT` (8775).

The page shows a **Command link** panel when it is served this way. Opened anywhere else, including the published demo, the link code does not run and nothing is sent.

The page source never names ARGUS; the bridge tells the page what to call the command layer. For a run or recording a customer will see:

```
LINK_NAME="the command layer" LINK_TAG="Red Ridge AI" node argus-link/bridge.mjs
```

## What happens

```
browser page  <->  bridge.mjs  <->  ARGUS (separate process)
```

1. The bridge starts an isolated ARGUS, logs in with a badge, and opens ARGUS's event stream.
2. The page reports the fleet (position and status of each drone) once a second.
3. A drone finds the person. With the link up, that drone stops on the find and keeps reporting it, and the bridge posts the detection to ARGUS's ingest endpoint. ARGUS opens a track.
4. ARGUS's tasking engine matches the search policy, picks the nearest available drone that can hold overwatch (the one that made the find), and raises an approval request.
5. The request appears on the page. **Approve**: ARGUS records the decision and releases the command; the drone holds overwatch and the other drones take over its ground. **Deny**, or no answer within two minutes: nothing is released and the drone resumes the search.
6. ARGUS's audit log records each request and decision.

## Isolation

ARGUS runs on a machine where the live bots share its checkout, so the instance started here is walled off:

- **No real credentials.** ARGUS's `.env` is never loaded, and the process gets a clean environment with only what the bridge passes.
- **Throwaway keys.** The ingest key, link key, signing secret and badge PIN are generated per run and exist only in the bridge and the ARGUS child.
- **Scratch state.** `HOME` points at a temp folder, so ARGUS's approval log and pending requests never touch the real `~/.alfred`.
- **Local only.** Both the bridge and ARGUS bind to 127.0.0.1.
- **No AI calls, no alerts.** With no credentials there is no model key and no Telegram or SMS, and ARGUS's TAK publishing is never started.

## What is ARGUS and what is added here

ARGUS's own, unmodified: the authenticated ingest endpoint, the track correlator, the fleet registry, the tasking engine and its policy mechanism, the approval engine with expiry and audit log, badge login, and the event stream.

Added by `argus_isolated.py`, because ARGUS does not offer them over HTTP today:

- a route to register and update a fleet;
- the search policy (a person found on a search gets a hold-overwatch proposal) and the device driver that hands released commands to the bridge;
- an approval channel. ARGUS's built-in one is its Telegram bot;
- a timer that asks ARGUS to expire unanswered requests;
- mounting ARGUS's ingest routes (see the first finding below).

## Check

`link-check.mjs` starts everything and drives the real page in a headless browser, checking the page and ARGUS at each step: refusals without keys, the track, the proposal, approve, deny, the audit log, and that the real ARGUS state on the machine is unchanged.

```
npm i playwright && npx playwright install chromium && node argus-link/link-check.mjs
```

Set `LINK_CHECK_EXPIRY=1` to also leave a request unanswered and check that it expires and the drone resumes (adds about two minutes). Last run with it: 15 of 15 passed.

## Found in ARGUS while wiring this

Nothing was changed in ARGUS. These are for a later pass there.

1. **The standalone app does not serve its ingest API.** `alfred/argus/standalone.py` imports `register_update_callback` from `alfred/argus/flock_client.py`, which does not define it. The import fails, the app reports "demo" mode, and `/api/hivemind/*` is never mounted.
2. **Approvals on the dashboard stream do not release anything.** The stream accepts `approval.response` frames but only echoes and logs them. Nothing in the ARGUS package passes them to the approval engine, whose only delivery channel is the Telegram bot.
3. **AI scoring is threat scoring.** The prompt asks for a threat assessment for law enforcement. It is not used here; a found missing person is not a threat. Search triage would need its own profile in ARGUS.
4. **Stale tracks are dropped only when something new arrives.** The correlator prunes inside ingest, so on a quiet system a track with no sensor on it stays active.

## Limits

- The drones are simulated; ARGUS is real but isolated, with no AI scoring, no TAK map output and no real officers.
- One policy, one device type. The link uses ARGUS internals, so it has to follow ARGUS when those change.
- ARGUS sees wall-clock time while the simulation runs in fast-forward.
- The finding drone always wins the proposal because it is closest. A second drone confirming the find, which is what would make it a fused two-sensor track in ARGUS, is not built.
