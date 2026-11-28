// Checks on the planner and the drop-out re-plan, run against the real page in a headless browser:
//  1. every piece of unsearched ground is within camera reach of some planned pass (no holes)
//  2. two drones never have passes that overlap on the same row
//  3. a search that loses one or more drones still ends with all ground searched and the person found
//
// Run:  npm i playwright && npx playwright install chromium && node checks/planner-check.mjs
import { chromium } from 'playwright';
import http from 'http';
import fs from 'fs';

const PAGE = new URL('../index.html', import.meta.url).pathname;
const wrap = () => '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<style>body{margin:0}[hidden]{display:none!important}</style></head><body>' + fs.readFileSync(PAGE, 'utf8') + '</body></html>';
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(wrap()); });
await new Promise(r => server.listen(4876, r));
const browser = await chromium.launch();
let failed = 0, passed = 0;

const AUDIT = `
window.__audit = function (p, drones) {
  const byRow = {};
  drones.forEach(d => {
    for (let i = 0; i < d.work.length; i++) {
      if (!d.work[i]) continue;
      const k = d.path[i][1].toFixed(1);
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
  return { holes: Math.round(holes), overlaps, minGap: isFinite(minGap) ? Math.round(minGap) : null };
};`;

function report(ok, label, detail) {
  ok ? passed++ : failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + label + '  ' + detail);
}

// ---- 1. initial plans across shapes, fleet sizes and altitudes ----
{
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
  await page.goto('http://localhost:4876/');
  await page.addScriptTag({ content: AUDIT });
  const shapes = {
    'circle r150': { type: 'circle', cx: 752, cy: 704, r: 150 },
    'circle r350': { type: 'circle', cx: 752, cy: 704, r: 350 },
    'circle r600': { type: 'circle', cx: 900, cy: 720, r: 600 },
    'L-shape': { type: 'poly', pts: [[300, 300], [1100, 300], [1100, 620], [700, 620], [700, 1100], [300, 1100]] },
    'thin wedge': { type: 'poly', pts: [[400, 400], [1500, 520], [1450, 640], [420, 900]] },
  };
  const worst = { holes: 0, overlaps: 0, minGap: Infinity }, bad = [];
  let n = 0;
  for (const [name, shape] of Object.entries(shapes)) for (const k of [1, 2, 3, 4, 5]) for (const alt of [40, 80, 120]) {
    const r = await page.evaluate(([shape, k, alt]) => {
      area = shape; droneN = k; document.getElementById('alt').value = alt;
      const p = makePlan();
      return p ? window.__audit(p, p.drones) : null;
    }, [shape, k, alt]);
    n++;
    if (!r) { bad.push(name + ' k=' + k + ' alt=' + alt + ': no plan'); continue; }
    worst.holes = Math.max(worst.holes, r.holes); worst.overlaps += r.overlaps;
    if (r.minGap !== null) worst.minGap = Math.min(worst.minGap, r.minGap);
    if (r.holes > 0 || r.overlaps > 0) bad.push(name + ' k=' + k + ' alt=' + alt + ': holes ' + r.holes + ' m, overlaps ' + r.overlaps);
  }
  report(!bad.length, 'initial plans, ' + n + ' configurations', 'worst hole ' + worst.holes + ' m, overlaps ' + worst.overlaps +
    ', closest two drones get on a row ' + worst.minGap + ' m' + (bad.length ? '\n     ' + bad.join('\n     ') : ''));
  await page.close();
}

// ---- 2. drop-out scenarios, run to completion ----
async function scenario(label, drones, losses) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.goto('http://localhost:4876/');
  await page.addScriptTag({ content: AUDIT });
  for (let i = 3; i < drones; i++) await page.click('#dPlus');
  for (let i = 3; i > drones; i--) await page.click('#dMinus');
  await page.click('#btnPrimary');
  await page.click('#btnPrimary');
  const notes = [];
  let ok = true;
  for (const [idx, atPct] of losses) {
    await page.waitForFunction((p) => parseInt(document.getElementById('kpiCov').textContent) >= p, atPct, { timeout: 90000 });
    const r = await page.evaluate((idx) => {
      const openBefore = openLength(plan.rows);
      failDrone(idx);
      const surv = plan.drones.filter(d => d.status !== 'offline');
      return Object.assign(window.__audit(plan, surv), {
        openBefore: Math.round(openBefore),
        routes: surv.map(d => d.name + ' ' + Math.round(d.len) + ' m (' + Math.round(d.pathWork) + ' search)').join(', '),
      });
    }, idx);
    if (r.holes > 0 || r.overlaps > 0) ok = false;
    notes.push('lose #' + (idx + 1) + ' at ' + atPct + '%: ' + r.openBefore + ' m of ground still open, holes ' + r.holes +
      ' m, overlaps ' + r.overlaps + ', min gap ' + r.minGap + ' m; ' + r.routes);
  }
  await page.waitForFunction(() => document.getElementById('statusPill').textContent === 'Search complete', null, { timeout: 240000 });
  const end = await page.evaluate(() => ({
    cov: document.getElementById('kpiCov').textContent, open: Math.round(openLength(plan.rows)),
    clock: document.getElementById('kpiClock').textContent, fired: detect.fired, by: detect.by,
  }));
  if (end.cov !== '100%' || end.open > 5 || !end.fired || errs.length) ok = false;
  report(ok, label, (notes.length ? '\n     ' + notes.join('\n     ') : '') + '\n     finished ' + end.cov + ' (' + end.open + ' m open) at ' +
    end.clock + ', person found by ' + end.by + (errs.length ? ' ERRORS ' + errs.join('; ') : ''));
  await page.close();
}

await scenario('3 drones, lose the middle one at 30%', 3, [[1, 30]]);
await scenario('3 drones, lose the left one at 55%', 3, [[0, 55]]);
await scenario('5 drones, lose the 4th at 40%', 5, [[3, 40]]);
await scenario('5 drones, lose two (2nd at 25%, 5th at 50%)', 5, [[1, 25], [4, 50]]);
await scenario('2 drones, lose one at 20%', 2, [[1, 20]]);
await scenario('3 drones, no loss', 3, []);

await browser.close(); server.close();
console.log('RESULT: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
