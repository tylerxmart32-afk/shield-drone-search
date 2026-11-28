// Checks on the planner and the drop-out re-plan, run against the real page in a headless browser:
//  1. plans: every piece of unsearched ground is within camera reach of some planned pass (no holes),
//     and two drones' passes on the same row never overlap or come closer than a quarter swath less 2.5 m
//  2. stress: seeded random searches with random drones lost at random times, and half the time the
//     finding drone leaving the search to hold on the find, stepped deterministically;
//     the same two properties must hold after every re-plan, and every search must end fully searched
//     with the person found
//  3. end to end: a few real-time runs through the actual buttons
//
// Run:  npm i playwright && npx playwright install chromium && node checks/planner-check.mjs [seed] [trials]
import { chromium } from 'playwright';
import http from 'http';
import fs from 'fs';

const SEED = Number(process.argv[2] || 20261128), TRIALS = Number(process.argv[3] || 400);
const PAGE = new URL('../index.html', import.meta.url).pathname;
const wrap = () => '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<style>body{margin:0}[hidden]{display:none!important}</style></head><body>' + fs.readFileSync(PAGE, 'utf8') + '</body></html>';
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(wrap()); });
await new Promise(r => server.listen(4876, r));
const browser = await chromium.launch();
let failed = 0, passed = 0;

const SHAPES = {
  'circle r150': { type: 'circle', cx: 752, cy: 704, r: 150 },
  'circle r350': { type: 'circle', cx: 752, cy: 704, r: 350 },
  'circle r600': { type: 'circle', cx: 900, cy: 720, r: 600 },
  'L-shape': { type: 'poly', pts: [[300, 300], [1100, 300], [1100, 620], [700, 620], [700, 1100], [300, 1100]] },
  'thin wedge': { type: 'poly', pts: [[400, 400], [1500, 520], [1450, 640], [420, 900]] },
};

const HELPERS = `
window.__audit = function (p, drones) {
  const byRow = {};
  drones.forEach(d => {
    for (let i = 0; i < d.work.length; i++) {
      if (!d.work[i]) continue;
      const k = d.path[i + 1][1].toFixed(1);
      (byRow[k] = byRow[k] || []).push({ n: d.name, a: Math.min(d.path[i][0], d.path[i + 1][0]), b: Math.max(d.path[i][0], d.path[i + 1][0]) });
    }
  });
  let holes = 0, overlaps = 0, minGap = Infinity;
  p.rows.forEach(r => {
    let open = r.open.map(s => s.slice());
    (byRow[r.y.toFixed(1)] || []).forEach(q => { open = subtract(open, q.a - p.reach, q.b + p.reach); });
    open.forEach(([a, b]) => { if (b - a >= 2) holes += b - a; });
  });
  Object.values(byRow).forEach(list => {
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      if (list[i].n === list[j].n) continue;
      const gap = Math.max(list[i].a, list[j].a) - Math.min(list[i].b, list[j].b);
      if (gap < 0) overlaps++;
      minGap = Math.min(minGap, gap);
    }
  });
  // strips are at least one swath wide, so two drones' passes on a row should be at least this far apart
  const floor = p.swath / 4 - MIN_PASS / 2;
  return { holes: Math.round(holes), overlaps, minGap: isFinite(minGap) ? Math.round(minGap) : null, tooClose: isFinite(minGap) && minGap < floor - 0.5, floor: Math.round(floor) };
};
window.__stress = function (shapes, seed, trials) {
  const rnd = mulberry32(seed), names = Object.keys(shapes), fails = [];
  let replans = 0, holds = 0, minGap = Infinity, ran = 0;
  const canSearch = (d) => d.status === 'searching' || d.status === 'done';
  for (let t = 0; t < trials; t++) {
    const name = names[Math.floor(rnd() * names.length)];
    const k = 2 + Math.floor(rnd() * 4), alt = [40, 80, 120][Math.floor(rnd() * 3)];
    const desc = 'trial ' + t + ' (' + name + ', ' + k + ' drones, ' + alt + ' m)';
    area = JSON.parse(JSON.stringify(shapes[name])); droneN = k; document.getElementById('alt').value = alt;
    doPlan();
    if (!plan || plan.drones.length < 2) continue;
    ran++;
    launch(); cancelAnimationFrame(sim.raf);
    const nominal = Math.max(...plan.drones.map(d => takeoffTime(plan.alt) + d.dur));
    const losses = [];
    for (let i = 0, n = 1 + Math.floor(rnd() * (plan.drones.length - 1)); i < n; i++) losses.push(rnd() * nominal * 1.2);
    losses.sort((a, b) => a - b);
    let steps = 0, holdTried = false;
    const check = (what) => {
      const a = window.__audit(plan, plan.drones.filter(d => d.status !== 'offline'));
      if (a.minGap !== null) minGap = Math.min(minGap, a.minGap);
      if (a.holes > 0 || a.overlaps > 0 || a.tooClose) fails.push(desc + ' ' + what + ' at ' + Math.round(sim.elapsed) + ' s: holes ' + a.holes + ' m, overlaps ' + a.overlaps + ', closest ' + a.minGap + ' m (floor ' + a.floor + ' m)');
    };
    while (plan.drones.some(d => d.status === 'searching') && steps++ < 100000) {
      stepSim(0.5);
      // half the time, the drone that makes the find leaves the search to hold on it
      if (detect.fired && !holdTried) {
        holdTried = true;
        const di = plan.drones.findIndex(d => d.name === detect.by);
        if (rnd() < 0.5 && plan.drones[di].status === 'searching' && plan.drones.some((d, i) => i !== di && canSearch(d))) {
          holdDrone(di, detect.pt); holds++;
          check('after a hold');
        }
      }
      while (losses.length && sim.elapsed >= losses[0]) {
        losses.shift();
        // only lose a drone while another is still free to take over its ground
        const cands = plan.drones.map((d, i) => i).filter(i => plan.drones[i].status === 'searching' && plan.drones.some((d, j) => j !== i && canSearch(d)));
        if (!cands.length) break;
        failDrone(cands[Math.floor(rnd() * cands.length)]);
        replans++;
        check('after a loss');
      }
    }
    const open = openLength(plan.rows);
    if (open > 5) fails.push(desc + ': ended with ' + Math.round(open) + ' m unsearched');
    if (!detect.fired) fails.push(desc + ': person never found');
    if (steps >= 100000) fails.push(desc + ': did not finish');
  }
  return { ran, replans, holds, minGap: isFinite(minGap) ? minGap : null, fails };
};`;

function report(ok, label, detail) {
  ok ? passed++ : failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + label + '  ' + detail);
}

// ---- 1. initial plans across shapes, fleet sizes and altitudes ----
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
  await page.goto('http://localhost:4876/');
  await page.addScriptTag({ content: HELPERS });
  const worst = { holes: 0, overlaps: 0, minGap: Infinity }, bad = [];
  let n = 0;
  for (const [name, shape] of Object.entries(SHAPES)) for (const k of [1, 2, 3, 4, 5]) for (const alt of [40, 80, 120]) {
    const r = await page.evaluate(([shape, k, alt]) => {
      area = shape; droneN = k; document.getElementById('alt').value = alt;
      const p = makePlan();
      return p ? window.__audit(p, p.drones) : null;
    }, [shape, k, alt]);
    n++;
    if (!r) { bad.push(name + ' k=' + k + ' alt=' + alt + ': no plan'); continue; }
    worst.holes = Math.max(worst.holes, r.holes); worst.overlaps += r.overlaps;
    if (r.minGap !== null) worst.minGap = Math.min(worst.minGap, r.minGap);
    if (r.holes > 0 || r.overlaps > 0 || r.tooClose) bad.push(name + ' k=' + k + ' alt=' + alt + ': holes ' + r.holes + ' m, overlaps ' + r.overlaps + ', closest ' + r.minGap + ' m (floor ' + r.floor + ' m)');
  }
  report(!bad.length, 'plans, ' + n + ' configurations', 'worst hole ' + worst.holes + ' m, overlaps ' + worst.overlaps +
    ', smallest same-row gap between two drones ' + worst.minGap + ' m' + (bad.length ? '\n     ' + bad.join('\n     ') : ''));
  await page.close();
}

// ---- 2. seeded stress: random searches, random losses ----
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.goto('http://localhost:4876/');
  await page.addScriptTag({ content: HELPERS });
  const r = await page.evaluate(([shapes, seed, trials]) => window.__stress(shapes, seed, trials), [SHAPES, SEED, TRIALS]);
  report(!r.fails.length && !errs.length, 'stress, seed ' + SEED + ': ' + r.ran + ' searches, ' + r.replans + ' drones lost, ' + r.holds + ' drones holding on a find',
    'failures ' + r.fails.length + ', smallest same-row gap after a re-plan ' + r.minGap + ' m' +
    (r.fails.length ? '\n     ' + r.fails.slice(0, 12).join('\n     ') + (r.fails.length > 12 ? '\n     ... and ' + (r.fails.length - 12) + ' more' : '') : '') +
    (errs.length ? '\n     PAGE ERRORS ' + errs.slice(0, 3).join('; ') : ''));
  await page.close();
}

// ---- 3. end to end through the real buttons, in real time ----
async function scenario(label, drones, losses) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.goto('http://localhost:4876/');
  await page.click('#btnSpeed');
  for (let i = 3; i < drones; i++) await page.click('#dPlus');
  for (let i = 3; i > drones; i--) await page.click('#dMinus');
  await page.click('#btnPrimary');
  await page.click('#btnPrimary');
  for (const [nth, atPct] of losses) {
    await page.waitForFunction((p) => parseInt(document.getElementById('kpiCov').textContent) >= p, atPct, { timeout: 90000 });
    const btn = nth ? page.locator('#fleet li:nth-child(' + nth + ') .off') : page.locator('#fleet li .off:visible').first();
    await btn.click();
  }
  await page.waitForFunction(() => document.getElementById('statusPill').textContent === 'Search complete', null, { timeout: 240000 });
  const end = await page.evaluate(() => ({
    cov: document.getElementById('kpiCov').textContent, open: Math.round(openLength(plan.rows)),
    clock: document.getElementById('kpiClock').textContent, fired: detect.fired, by: detect.by,
    offline: plan.drones.filter(d => d.status === 'offline').length,
  }));
  const ok = end.cov === '100%' && end.open <= 5 && end.fired && end.offline === losses.length && !errs.length;
  report(ok, label, 'finished ' + end.cov + ' at ' + end.clock + ', ' + end.offline + ' offline, person found by ' + end.by +
    (errs.length ? ' ERRORS ' + errs.join('; ') : ''));
  await page.close();
}
await scenario('end to end: 3 drones, lose the middle one at 30%', 3, [[2, 30]]);
await scenario('end to end: 5 drones, lose the 2nd at 25% and another at 50%', 5, [[2, 25], [null, 50]]);
await scenario('end to end: 3 drones, no loss', 3, []);

await browser.close(); server.close();
console.log('RESULT: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
