// End-to-end check of the ARGUS link: starts the bridge (which starts an isolated ARGUS), drives the real
// page in a headless browser, and checks both sides of every step.
//
// Run:  npm i playwright && npx playwright install chromium && node argus-link/link-check.mjs
//   LINK_CHECK_EXPIRY=1   also leave one proposal unanswered until ARGUS expires it (adds about 2 minutes)
//   LINK_AI=1             let ARGUS call the model to assess each find (see bridge.mjs); checks a real answer
//   ALFRED_DIR=...        the ARGUS checkout to run (see bridge.mjs)
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LINK = 'http://localhost:' + (process.env.LINK_PORT || 8780);
const ARGUS = 'http://127.0.0.1:' + (process.env.ARGUS_PORT || 8775);
const SHOT = process.env.LINK_SHOT || '';
const AI = process.env.LINK_AI === '1';
let passed = 0, failed = 0;
const check = (ok, label, detail) => { ok ? passed++ : failed++; console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail ? '  ' + detail : '')); };

// the real approval state on this machine must not change while the check runs: the folder the live
// bots use, and the folder a real ARGUS server would use
const realDirs = [path.join(os.homedir(), '.alfred', 'approvals'), path.join(os.homedir(), '.alfred', 'argus', 'approvals')];
const snapshot = () => realDirs.map(dir => !fs.existsSync(dir) ? '(none)'
  : fs.readdirSync(dir).map(f => { const s = fs.statSync(path.join(dir, f)); return f + ':' + s.size + ':' + s.mtimeMs; }).sort().join('|')).join(' || ');
const realBefore = snapshot();

const bridge = spawn(process.execPath, [path.join(HERE, 'bridge.mjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
bridge.stdout.on('data', d => { out += d; });
bridge.stderr.on('data', d => { out += d; });
const stopBridge = () => { try { bridge.kill('SIGINT'); } catch { /* already gone */ } };
process.on('exit', stopBridge);

const t0 = Date.now();
while (!out.includes('Open the linked demo')) {
  if (Date.now() - t0 > 120000 || bridge.exitCode !== null) { console.log(out); console.log('FAIL bridge did not start'); process.exit(1); }
  await new Promise(r => setTimeout(r, 200));
}
const sandbox = (out.match(/state in ([^)]+)\)/) || [])[1];
const state = async () => (await fetch(LINK + '/link/state')).json();
const code = async (url, init) => (await fetch(url, init)).status;

// ---- ARGUS refuses callers without its keys ----
const obs = { device_id: 'x', device_type: 'uas', class_name: 'person', confidence: 0.9, lat: 40.3, lon: -74.13 };
const post = (body, headers) => ({ method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, headers || {}), body: JSON.stringify(body) });
const refusals = [
  await code(ARGUS + '/api/hivemind/observation', post(obs)),
  await code(ARGUS + '/api/hivemind/observation', post(obs, { authorization: 'Bearer wrong' })),
  await code(ARGUS + '/api/link/state'),
  await code(ARGUS + '/api/argus/auth/token', post({ badge_id: 'shield.link', pin: 'wrong' })),
];
check(refusals.every(c => c === 401), 'ARGUS refuses unauthenticated callers', 'ingest without key ' + refusals[0] + ', wrong key ' + refusals[1] + ', link state ' + refusals[2] + ', bad badge PIN ' + refusals[3]);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
const errs = [];
page.on('pageerror', e => errs.push(e.message));
await page.goto(LINK + '/');
await page.waitForSelector('#linkPanel:not([hidden])', { timeout: 15000 });
check(true, 'page connects to the command link');

async function runToProposal() {
  await page.click('#btnPrimary');
  await page.click('#btnPrimary');
  await page.waitForSelector('#alertCard:not([hidden])', { timeout: 180000 });
  const finder = ((await page.textContent('#alertMeta')).match(/UAS-\d+/) || [])[0];
  await page.waitForSelector('#linkApprovals .appr', { timeout: 15000 });
  return finder;
}
// ARGUS's read on the find arrives on its stream a few seconds after the proposal.
const logHas = (text) => page.evaluate((text) => document.getElementById('log').textContent.includes(text), text);
async function waitForAssessment() {
  if (AI) await page.waitForSelector('#linkApprovals .appr .assess .urg', { timeout: 90000 });
  else await page.waitForFunction(() => document.getElementById('log').textContent.includes('No assessment of the find'), null, { timeout: 30000 });
  return (await page.textContent('#linkApprovals .appr .assess')).replace(/\s+/g, ' ').trim();
}
const fleetStatus = (s, id) => (s.fleet.find(d => d.device_id === id) || {}).status;
const pageStatus = (id) => page.evaluate((id) => { const li = [...document.querySelectorAll('#fleet li')].find(l => l.querySelector('.nm').textContent === id); return li && li.dataset.s; }, id);

// ---- run 1: approve ----
const finder = await runToProposal();
let s = await state();
const proposal = await page.textContent('#linkApprovals .appr');
const trackLine = await page.textContent('#linkTrack');
check(/Track ht-[0-9a-f]+/.test(trackLine), 'detection opens a track in ARGUS', trackLine);
check(s.pending_approvals.length === 1 && proposal.includes(finder) && s.policies.join() === 'hold_overwatch_on_find', 'ARGUS proposes overwatch by the drone that made the find, from its own search policy', 'policies in ARGUS: ' + s.policies.join(', '));
check(await pageStatus(finder) === 'paused', 'the finding drone holds position while command decides', finder + ' is ' + await pageStatus(finder));

const read = await waitForAssessment();
s = await state();
if (AI) {
  const urgency = await page.textContent('#linkApprovals .appr .assess .urg');
  check(['Routine', 'Priority', 'Immediate'].includes(urgency) && /\d+% likely the missing person/.test(read), 'ARGUS assesses the find with the model and the card shows it', read);
  check(s.triage.calls_last_minute === 1 && s.triage.usage.input_tokens > 0 && s.triage.usage.output_tokens > 0, 'exactly one model call for the find', 'calls ' + s.triage.calls_last_minute + ', tokens in ' + s.triage.usage.input_tokens + ' out ' + s.triage.usage.output_tokens);
} else {
  check(read.includes('Not available') && s.triage.calls_last_minute === 0, 'with no model key ARGUS reports the find without an assessment, and the card says so', read);
}

await page.click('#linkApprovals .appr .yes');
await page.waitForSelector('#fleet li[data-s="holding"]', { timeout: 15000 });
const holder = await page.evaluate(() => document.querySelector('#fleet li[data-s="holding"] .nm').textContent);
await page.waitForTimeout(4000);
s = await state();
check(holder === finder, 'approval releases the command and that drone holds overwatch', holder + ' holding on the page');
check(fleetStatus(s, holder) === 'busy' && s.approval_stats.approved === 1 && s.pending_approvals.length === 0, 'ARGUS shows the drone tasked and the approval recorded', 'ARGUS fleet: ' + s.fleet.map(d => d.device_id + ' ' + d.status).join(', '));
check(out.includes('ARGUS recorded decision: approved by shield.link'), 'the decision went to ARGUS on its own stream, as the logged-in commander');
const tr = s.tracks.filter(t => t.class_name === 'person');
check(tr.length === 1 && tr[0].observation_count >= 3 && tr[0].contributing_devices.join() === holder, 'the holding drone keeps one track alive in ARGUS', tr.length + ' track, ' + (tr[0] ? tr[0].observation_count + ' observations from ' + tr[0].contributing_devices.join() : 'none'));
if (SHOT) await page.screenshot({ path: SHOT });

await page.click('#btnNotify');
await page.waitForFunction(() => /Search (complete|ended)/.test(document.getElementById('statusPill').textContent), null, { timeout: 240000 });
let end = await page.evaluate(() => ({ pill: document.getElementById('statusPill').textContent, cov: document.getElementById('kpiCov').textContent }));
check(end.pill === 'Search complete' && end.cov === '100%', 'the other drones finish the search', end.pill + ', ' + end.cov + ' searched');

// ---- run 2: deny ----
await page.click('#btnReset');
const finder2 = await runToProposal();
await page.click('#linkApprovals .appr .no');
await page.waitForFunction((id) => { const li = [...document.querySelectorAll('#fleet li')].find(l => l.querySelector('.nm').textContent === id); return li && li.dataset.s === 'searching'; }, finder2, { timeout: 15000 });
await page.waitForTimeout(1500);
s = await state();
check(s.approval_stats.denied === 1 && fleetStatus(s, finder2) === 'available' && !(await page.$('#fleet li[data-s="holding"]')), 'a denied proposal releases nothing and the drone resumes', finder2 + ' back to searching; ARGUS fleet: ' + s.fleet.map(d => d.device_id + ' ' + d.status).join(', '));
await page.waitForFunction(() => /Search (complete|ended)/.test(document.getElementById('statusPill').textContent), null, { timeout: 240000 });
end = await page.evaluate(() => ({ pill: document.getElementById('statusPill').textContent, cov: document.getElementById('kpiCov').textContent }));
check(end.pill === 'Search complete' && end.cov === '100%', 'the search completes after a denial', end.pill + ', ' + end.cov + ' searched');

// ---- run 3 (optional): leave the proposal unanswered until ARGUS expires it ----
const EXPIRY = process.env.LINK_CHECK_EXPIRY === '1';
if (EXPIRY) {
  await page.click('#btnReset');
  const finder3 = await runToProposal();
  await page.waitForFunction((id) => { const li = [...document.querySelectorAll('#fleet li')].find(l => l.querySelector('.nm').textContent === id); return li && li.dataset.s !== 'paused'; }, finder3, { timeout: 170000 });
  await page.waitForTimeout(1500);
  s = await state();
  check(s.approval_stats.expired === 1 && await pageStatus(finder3) !== 'holding' && s.pending_approvals.length === 0, 'an unanswered proposal expires and the drone resumes', finder3 + ' is ' + await pageStatus(finder3) + '; ARGUS approvals: ' + JSON.stringify(s.approval_stats));
}
check(!errs.length, 'no page errors', errs.join('; '));

await browser.close();
stopBridge();
await new Promise(r => setTimeout(r, 500));

// ---- every find was assessed once ----
const assessed = [...out.matchAll(/ARGUS assessment for (\S+):/g)].map(m => m[1]);
const finds = EXPIRY ? 3 : 2;
check(assessed.length === finds && new Set(assessed).size === finds, 'ARGUS assessed each find once', assessed.length + ' assessments for ' + finds + ' finds');

// ---- ARGUS's own audit log has every request and decision, and the real approval state is untouched ----
const auditFile = path.join(sandbox || '', 'approvals', 'audit.jsonl');
const audit = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split('\n') : [];
const expected = EXPIRY ? 6 : 4;
const sharedStyle = fs.existsSync(path.join(sandbox || '', 'home', '.alfred', 'approvals'));
check(audit.length === expected && !sharedStyle, 'ARGUS audit log holds every request and decision, in its own approvals folder', audit.length + ' entries, expected ' + expected);
check(snapshot() === realBefore, 'real approval state on this machine is untouched', realDirs.join(', '));

console.log('\n--- bridge trace ---\n' + out.trim());
console.log('\nRESULT: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
