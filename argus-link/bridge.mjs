#!/usr/bin/env node
// Search link bridge. Starts an isolated local ARGUS, serves the demo page, and relays between them.
//
//   browser page  <->  this bridge  <->  ARGUS (separate process, authenticated)
//
// The page never holds an ARGUS credential: it talks to the bridge on the same origin, and the bridge
// calls ARGUS with keys it generated for this run. Detections go in through ARGUS's own intake.
// Tracks, approval requests, decisions, expiries and find assessments all travel on ARGUS's own event
// stream, where the bridge is logged in as a commander. Only the released command comes back another
// way, from the device driver.
//
// Run:  node argus-link/bridge.mjs
//   ALFRED_DIR=/path/to/ALFRED_AGENT   the ARGUS checkout to run (default ~/ALFRED_AGENT). It must
//                                      contain the approval bridge and search profile.
//   ALFRED_PYTHON=/path/to/python      its interpreter (default <ALFRED_DIR>/.venv/bin/python, then
//                                      ~/ALFRED_AGENT/.venv/bin/python)
//   LINK_AI=1                          let ARGUS call the model to assess the find. Reads one value,
//                                      ANTHROPIC_API_KEY, from LINK_AI_ENV (default
//                                      ~/shield-instant-translator/.env) and hands it to the isolated
//                                      ARGUS. It is never printed and never written anywhere.
//   LINK_NAME / LINK_TAG               what the command layer is called on the page. Customer-facing:
//                                      LINK_NAME="the command layer" LINK_TAG="Red Ridge AI"
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, '..', 'index.html');
const ALFRED_DIR = process.env.ALFRED_DIR || path.join(os.homedir(), 'ALFRED_AGENT');
const LINK_PORT = Number(process.env.LINK_PORT || 8780);
const ARGUS_PORT = Number(process.env.ARGUS_PORT || 8775);
const ARGUS = 'http://127.0.0.1:' + ARGUS_PORT;
const BADGE = 'shield.link';
const LINK_NAME = process.env.LINK_NAME || 'ARGUS';
const LINK_TAG = process.env.LINK_TAG || 'ARGUS, local instance';
const LINK_AI = process.env.LINK_AI === '1';
// The demo scenario, as the page states it. Sent with each detection so ARGUS can assess the find.
const INCIDENT = 'INC-1128-042';
const SUBJECT = { description: 'Missing person, male, 78', last_seen: 'near the Kettle Creek trailhead' };
const AREA = 'Kettle Creek Woods';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const rand = (n) => crypto.randomBytes(n).toString('hex');
const fail = (msg) => { console.error(msg); process.exit(1); };

// ---- which ARGUS -------------------------------------------------------------
if (!fs.existsSync(path.join(ALFRED_DIR, 'alfred', 'argus', 'approval_bridge.py'))) {
  fail('The ARGUS checkout at ' + ALFRED_DIR + ' does not have the approval bridge and search profile.\n' +
    'Set ALFRED_DIR to a checkout that does (the claude/argus-search-profile branch until it is merged).');
}
const python = [process.env.ALFRED_PYTHON, path.join(ALFRED_DIR, '.venv', 'bin', 'python'), path.join(os.homedir(), 'ALFRED_AGENT', '.venv', 'bin', 'python')]
  .find(p => p && fs.existsSync(p));
if (!python) fail('No ARGUS Python environment found (set ALFRED_PYTHON).');

// ---- model key for the find assessment (LINK_AI=1 only) ------------------------
function readModelKey() {
  const file = process.env.LINK_AI_ENV || path.join(os.homedir(), 'shield-instant-translator', '.env');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { fail('LINK_AI=1 but ' + file + ' cannot be read.'); }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[1].trim();
    const quoted = /^(['"])(.*)\1$/.exec(v);
    v = quoted ? quoted[2] : v.split(/\s+#/)[0].trim();
    if (v) return v;
  }
  return fail('LINK_AI=1 but ' + file + ' has no ANTHROPIC_API_KEY.');
}
const modelKey = LINK_AI ? readModelKey() : '';

// Secrets exist only in this process and the ARGUS child, for this run.
const keys = { hivemind: rand(24), link: rand(24), jwt: rand(32), pin: rand(8) };

// ---- isolated ARGUS ---------------------------------------------------------
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-link-'));
fs.mkdirSync(path.join(sandbox, 'home'));

const argusLog = fs.createWriteStream(path.join(sandbox, 'argus.log'));
const argus = spawn(python, [path.join(HERE, 'argus_isolated.py'), '--port', String(ARGUS_PORT)], {
  cwd: sandbox,
  // A clean environment: nothing inherited except PATH, so no real credential can reach ARGUS.
  env: Object.assign({
    PATH: process.env.PATH, HOME: path.join(sandbox, 'home'), LANG: 'en_US.UTF-8', PYTHONPATH: ALFRED_DIR,
    ARGUS_JWT_SECRET: keys.jwt, HIVEMIND_API_KEY: keys.hivemind, SHIELD_LINK_KEY: keys.link,
    ARGUS_BADGE_PINS: BADGE + ':' + keys.pin + ':commander',
    ARGUS_ALLOW_NO_AUTH: '0', HIVEMIND_ALLOW_NO_AUTH: '0', TAK_RECV_ENABLE: '0',
    // Search profile on, and only its policy: no slew or intercept proposals in a search.
    ARGUS_SEARCH_PROFILE: '1', HIVEMIND_DISABLE_DEFAULT_POLICIES: '1',
    ARGUS_APPROVALS_DIR: path.join(sandbox, 'approvals'), ARGUS_ARBITER_INTERVAL_S: '2',
  }, modelKey ? { ANTHROPIC_API_KEY: modelKey } : {}, process.env.LINK_AI_MODEL ? { ALFRED_MODEL: process.env.LINK_AI_MODEL } : {}),
  stdio: ['ignore', 'pipe', 'pipe'],
});
argus.stdout.pipe(argusLog); argus.stderr.pipe(argusLog);
let stopping = false;
argus.on('exit', (code) => { if (!stopping) { console.error('ARGUS exited (code ' + code + '). See ' + path.join(sandbox, 'argus.log')); process.exit(1); } });
function stop() { stopping = true; argus.kill(); process.exit(0); }
process.on('SIGINT', stop); process.on('SIGTERM', stop);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function argusCall(method, url, key, body) {
  const r = await fetch(ARGUS + url, {
    method, headers: Object.assign({ authorization: 'Bearer ' + key }, body ? { 'content-type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { ok: r.ok, status: r.status, json };
}

for (let i = 0; ; i++) {
  try { if ((await fetch(ARGUS + '/api/argus/health')).ok) break; } catch { /* not up yet */ }
  if (i > 240) { console.error('ARGUS did not come up. See ' + path.join(sandbox, 'argus.log')); stop(); }
  await sleep(250);
}

// ---- page clients (server-sent events) --------------------------------------
const clients = new Set();
function toPage(ev) {
  const line = 'data: ' + JSON.stringify(ev) + '\n\n';
  clients.forEach(res => res.write(line));
}

// ---- ARGUS event stream (its own WebSocket, JWT in the subprotocol) ----------
const tokenRes = await fetch(ARGUS + '/api/argus/auth/token', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ badge_id: BADGE, pin: keys.pin }),
});
if (!tokenRes.ok) { console.error('ARGUS refused the badge login (' + tokenRes.status + ').'); stop(); }
const { token, role } = await tokenRes.json();

const deciding = new Map();   // approval id -> resolver for the page's pending decision
function settle(id, result) {
  const done = deciding.get(id);
  if (done) { deciding.delete(id); done(result); }
}
function approvalToPage(f) {
  if (f.action_type !== 'device_tasking') return;
  // ARGUS's one-line subject: "<action> <device> → track <id>"
  const m = /^(\S+) (.+) → track (\S+)$/.exec(f.context || '');
  log('ARGUS asks approval:', f.context);
  toPage({ type: 'approval.request', id: f.id, device_id: m ? m[2] : '', action: m ? m[1] : '', track_id: f.entity_id, ttl_seconds: f.remaining_sec || f.timeout_sec, subject: f.context });
}

let streamOpen = false;
const ws = new WebSocket('ws://127.0.0.1:' + ARGUS_PORT + '/api/argus/stream', ['bearer', token]);
ws.addEventListener('open', () => { streamOpen = true; log('ARGUS stream open as', BADGE, '(' + role + ')'); });
ws.addEventListener('close', () => { streamOpen = false; });
ws.addEventListener('message', (m) => {
  let f; try { f = JSON.parse(m.data); } catch { return; }
  if (f.type === 'snapshot') {
    (f.approvals || []).forEach(approvalToPage);
  } else if (f.type === 'track.update') {
    toPage({ type: 'track', id: f.id, class_name: f.class_name, confidence: f.confidence, sensors: f.sensors,
      is_multi_sensor: f.is_multi_sensor, observation_count: f.observation_count, lat: f.lat, lon: f.lon });
  } else if (f.type === 'track.pruned') {
    log('ARGUS dropped track', f.id, '(no sensor on it for 30 s)');
    toPage({ type: 'track.pruned', id: f.id });
  } else if (f.type === 'approval.request') {
    approvalToPage(f);
  } else if (f.type === 'approval.response') {
    log('ARGUS recorded decision:', f.decision, 'by', f.commander_id);
    settle(f.id, { ok: true });
    toPage({ type: 'approval.resolved', id: f.id, decision: f.decision });
  } else if (f.type === 'approval.expired') {
    log('ARGUS closed request', f.id, 'with no decision');
    settle(f.id, { ok: false, error: 'expired' });
    toPage({ type: 'approval.resolved', id: f.id, decision: 'expired' });
  } else if (f.type === 'search.assessment') {
    log('ARGUS assessment for', f.entity_id + ':', f.status === 'ok' ? f.urgency + ', subject likelihood ' + f.subject_likelihood : 'unavailable (' + f.reason + ')');
    toPage({ type: 'assessment', track_id: f.entity_id, status: f.status, reason: f.reason, urgency: f.urgency,
      subject_likelihood: f.subject_likelihood, confidence: f.confidence, summary: f.summary,
      recommended_actions: f.recommended_actions, evidence: f.evidence, uncertainties: f.uncertainties, multi_sensor: f.multi_sensor });
  } else if (f.type === 'error') {
    log('ARGUS refused a frame:', f.code, f.message);
    if (f.id) settle(f.id, { ok: false, error: f.code });
  }
});

// ---- commands ARGUS released to the fleet (from the device driver) -------------
let seq = 0;
(async function pump() {
  for (;;) {
    try {
      const r = await argusCall('GET', '/api/link/events?after=' + seq, keys.link);
      for (const e of (r.json && r.json.events) || []) {
        seq = Math.max(seq, e.seq);
        if (e.type === 'tasking.fired') {
          log('ARGUS released command:', e.action, '->', e.device_id);
          toPage({ type: 'tasking.fired', device_id: e.device_id, action: e.action, params: e.params, track_id: e.track_id });
        }
      }
    } catch { /* ARGUS busy or stopping */ }
    await sleep(300);
  }
})();

// ---- events from the page -----------------------------------------------------
const STATUS = { available: 'available', busy: 'busy', offline: 'offline' };
async function fromPage(ev) {
  if (ev.type === 'fleet') {
    const devices = (ev.drones || []).slice(0, 32).map(d => ({ device_id: String(d.id), lat: d.lat, lon: d.lon, altitude_m: d.alt, status: STATUS[d.status] || 'available' }));
    if (!devices.length) return { ok: true };
    const r = await argusCall('POST', '/api/link/fleet', keys.link, { devices });
    return { ok: r.ok };
  }
  if (ev.type === 'detection' || ev.type === 'observation') {
    const r = await argusCall('POST', '/api/hivemind/observation', keys.hivemind, {
      device_id: String(ev.drone), device_type: 'uas', class_name: 'person', confidence: ev.confidence,
      lat: ev.lat, lon: ev.lon, altitude_m: ev.alt,
      attributes: {
        mission: 'sar', incident: INCIDENT, sensor: 'thermal', heat_signature: 'human-scale, stationary',
        subject: SUBJECT, search: { area: AREA, flight_time_s: Math.max(0, Math.round(Number(ev.flight_s) || 0)) },
      },
    });
    if (ev.type === 'detection') log('detection from', ev.drone, '-> ARGUS', r.ok ? 'track ' + r.json.track_id : 'refused it (' + r.status + ')');
    return { ok: r.ok, track_id: r.json && r.json.track_id, is_multi_sensor: r.json && r.json.is_multi_sensor };
  }
  if (ev.type === 'decision') {
    // The commander's decision goes to ARGUS on its own stream. ARGUS answers with the
    // approval.response broadcast, or with an error frame carrying the id.
    if (!streamOpen) return { ok: false, error: 'stream closed' };
    const id = String(ev.id);
    const answered = new Promise((resolve) => {
      deciding.set(id, resolve);
      setTimeout(() => settle(id, { ok: false, error: 'no answer' }), 8000);
    });
    ws.send(JSON.stringify({ type: 'approval.response', id, decision: ev.decision === 'approved' ? 'approved' : 'denied' }));
    return answered;
  }
  if (ev.type === 'note') { log('page:', String(ev.text || '').slice(0, 160)); return { ok: true }; }
  return { ok: false, error: 'unknown event' };
}

// ---- http ----------------------------------------------------------------------
const wrap = () => '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
  '<style>body{margin:0;font:14px system-ui}img{max-width:100%}[hidden]{display:none!important}</style></head><body>' + fs.readFileSync(PAGE, 'utf8') + '</body></html>';

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(wrap()); return; }
  if (req.method === 'GET' && url.pathname === '/link/status') { json(200, { link: true, stream: streamOpen, role, mode: 'isolated local instance', name: LINK_NAME, tag: LINK_TAG, ai: LINK_AI }); return; }
  if (req.method === 'GET' && url.pathname === '/link/state') { const r = await argusCall('GET', '/api/link/state', keys.link); json(r.ok ? 200 : 502, r.json || {}); return; }
  if (req.method === 'GET' && url.pathname === '/link/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('data: ' + JSON.stringify({ type: 'status', stream: streamOpen, role }) + '\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/link/event') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', async () => {
      let ev; try { ev = JSON.parse(body); } catch { json(400, { ok: false, error: 'bad json' }); return; }
      try { json(200, await fromPage(ev)); } catch (e) { json(502, { ok: false, error: 'ARGUS unreachable' }); }
    });
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(LINK_PORT, '127.0.0.1', () => {
  log('ARGUS isolated instance up on 127.0.0.1:' + ARGUS_PORT + ' (its .env not loaded, state in ' + sandbox + ')');
  log('ARGUS code: ' + ALFRED_DIR + '; find assessment: ' + (LINK_AI ? 'on (model key passed to the isolated instance only)' : 'off (no model key)'));
  log('Open the linked demo: http://localhost:' + LINK_PORT + '/');
});
