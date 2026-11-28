#!/usr/bin/env node
// Search link bridge. Starts an isolated local ARGUS, serves the demo page, and relays between them.
//
//   browser page  <->  this bridge  <->  ARGUS (separate process, authenticated)
//
// The page never holds an ARGUS credential: it talks to the bridge on the same origin, and the bridge
// calls ARGUS with keys it generated for this run. Detections go through ARGUS's own ingest endpoint
// and live track state comes from ARGUS's own event stream.
//
// Run:  node argus-link/bridge.mjs        (ALFRED_DIR=/path/to/ALFRED_AGENT if it is not ~/ALFRED_AGENT)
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
// What the command layer is called on the page. For a customer-facing run:
//   LINK_NAME="the command layer" LINK_TAG="Red Ridge AI" node argus-link/bridge.mjs
const LINK_NAME = process.env.LINK_NAME || 'ARGUS';
const LINK_TAG = process.env.LINK_TAG || 'ARGUS, local instance';
const INCIDENT = 'INC-1128-042';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const rand = (n) => crypto.randomBytes(n).toString('hex');

// Secrets exist only in this process and the ARGUS child, for this run.
const keys = { hivemind: rand(24), link: rand(24), jwt: rand(32), pin: rand(8) };

// ---- isolated ARGUS ---------------------------------------------------------
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-link-'));
fs.mkdirSync(path.join(sandbox, 'home'));
const python = path.join(ALFRED_DIR, '.venv', 'bin', 'python');
if (!fs.existsSync(python)) { console.error('No ARGUS Python environment at ' + python + ' (set ALFRED_DIR).'); process.exit(1); }

const argusLog = fs.createWriteStream(path.join(sandbox, 'argus.log'));
const argus = spawn(python, [path.join(HERE, 'argus_isolated.py'), '--port', String(ARGUS_PORT)], {
  cwd: sandbox,
  // A clean environment: nothing inherited except PATH, so no real credential can reach ARGUS.
  env: {
    PATH: process.env.PATH, HOME: path.join(sandbox, 'home'), LANG: 'en_US.UTF-8', PYTHONPATH: ALFRED_DIR,
    ARGUS_JWT_SECRET: keys.jwt, HIVEMIND_API_KEY: keys.hivemind, SHIELD_LINK_KEY: keys.link,
    ARGUS_BADGE_PINS: BADGE + ':' + keys.pin + ':commander',
    ARGUS_ALLOW_NO_AUTH: '0', HIVEMIND_ALLOW_NO_AUTH: '0', HIVEMIND_DISABLE_DEFAULT_POLICIES: '1', TAK_RECV_ENABLE: '0',
  },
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
let streamOpen = false;
const ws = new WebSocket('ws://127.0.0.1:' + ARGUS_PORT + '/api/argus/stream', ['bearer', token]);
ws.addEventListener('open', () => { streamOpen = true; log('ARGUS stream open as', BADGE, '(' + role + ')'); });
ws.addEventListener('close', () => { streamOpen = false; });
ws.addEventListener('message', (m) => {
  let f; try { f = JSON.parse(m.data); } catch { return; }
  if (f.type === 'track.update') {
    toPage({ type: 'track', id: f.id, class_name: f.class_name, confidence: f.confidence, sensors: f.sensors,
      is_multi_sensor: f.is_multi_sensor, observation_count: f.observation_count, lat: f.lat, lon: f.lon });
  } else if (f.type === 'track.pruned') {
    log('ARGUS dropped track', f.id, '(no sensor on it for 30 s)');
    toPage({ type: 'track.pruned', id: f.id });
  }
});

// ---- ARGUS approvals and released commands (link events) ---------------------
let seq = 0;
(async function pump() {
  for (;;) {
    try {
      const r = await argusCall('GET', '/api/link/events?after=' + seq, keys.link);
      for (const e of (r.json && r.json.events) || []) {
        seq = Math.max(seq, e.seq);
        if (e.type === 'approval.request') {
          const c = e.context || {};
          log('ARGUS asks approval:', e.subject);
          toPage({ type: 'approval.request', id: e.id, device_id: c.device_id, action: c.action, track_id: c.track_id, ttl_seconds: e.ttl_seconds, subject: e.subject });
        } else if (e.type === 'approval.resolved') {
          log('ARGUS recorded decision:', e.decision, 'by', e.officer);
          toPage({ type: 'approval.resolved', id: e.id, decision: e.decision });
        } else if (e.type === 'tasking.fired') {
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
      attributes: { mission: 'sar', sensor: 'thermal', incident: INCIDENT },
    });
    if (ev.type === 'detection') log('detection from', ev.drone, '-> ARGUS', r.ok ? 'track ' + r.json.track_id : 'refused it (' + r.status + ')');
    return { ok: r.ok, track_id: r.json && r.json.track_id, is_multi_sensor: r.json && r.json.is_multi_sensor };
  }
  if (ev.type === 'decision') {
    const r = await argusCall('POST', '/api/link/approvals/' + encodeURIComponent(String(ev.id)), keys.link, { decision: ev.decision === 'approved' ? 'approved' : 'denied', officer: BADGE });
    return { ok: r.ok, status: r.status };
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
  if (req.method === 'GET' && url.pathname === '/link/status') { json(200, { link: true, stream: streamOpen, role, mode: 'isolated local instance', name: LINK_NAME, tag: LINK_TAG }); return; }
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
  log('Open the linked demo: http://localhost:' + LINK_PORT + '/');
});
