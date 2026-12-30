'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHistory, changes, SAMPLE_MS } = require('./history');
const { normalizeSnapshot } = require('./dashboard');
const { formatUsage } = require('./read-usage');
const t0 = Date.parse('2026-12-31T14:55:00Z');
const iso = t => new Date(t).toISOString();

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-history-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return dir;
}
function sample(t, usedPercent = 50, reset = null, provider = 'codex') {
  const observedAt = iso(t);
  const raw = {provider, observedAt, limits:[{id:'a',label:'test',usedPercent,resetsAt:reset && iso(reset),windowMinutes:300}]};
  return {observedAt, providers:[{...normalizeSnapshot(raw,provider,t), status:'ok', private:'do not save'}]};
}

test('concurrent reads, unchanged cache, restart and out-of-order observations', async t => {
  const dir = await temp(t), save = createHistory(dir);
  await Promise.all([save(sample(t0)), save(sample(t0)), save(sample(t0 + 60000))]);
  const later = sample(t0 + SAMPLE_MS);
  await save(later);
  const [s] = await createHistory(dir)(sample(t0 + 100, 20), true);
  assert.deepEqual(s.points, [[t0,50,null],[t0+SAMPLE_MS,50,null]]);
  assert.deepEqual(s.events, []);
  assert.deepEqual(await fs.readdir(path.join(dir,'usage')), ['history.json']);
  assert.doesNotMatch(await fs.readFile(path.join(dir,'usage','history.json'),'utf8'), /private|do not save/);
});
test('only infer a reset from observations on both sides, even over New Year in Japan', async t => {
  const save = createHistory(await temp(t)), midnight = t0+SAMPLE_MS;
  await save(sample(t0,87,midnight));
  const fail = sample(midnight,0);
  fail.providers[0].status = 'error';
  await save(fail);
  const [before] = await save(sample(midnight,87,midnight), true);
  assert.equal(before.points.length,1);
  assert.deepEqual(before.events,[]);
  const [after] = await save(sample(midnight+1000,4,midnight+18000000), true);
  assert.deepEqual(after.events,[{kind:'scheduled',at:midnight,from:t0,to:midnight+1000,before:87,after:4}]);
});
test('schedule edits and unexplained decreases are not treated as scheduled resets', () => {
  assert.deepEqual(changes([[1,25,10],[2,30,12],[13,30,null]]),[]);
  assert.deepEqual(changes([[1,25,10],[2,0,10],[3,20,null],[4,17,null]]).map(e=>e.kind),['recovery','recovery']);
  assert.deepEqual(changes([[1,25,10],[15,32,22]]),[]);
  assert.equal(changes([[1,25,10],[15,0,null]])[0].at,10);
});
test('separate providers, durations, repeated Muse reports and rolling retention', async t => {
  const save = createHistory(await temp(t));
  const a = sample(t0), b = sample(t0,10,null,'muse'), c = sample(t0,30);
  c.providers[0].limits[0].windowMinutes = 10080;
  await save(a); await save(b); await save(c);
  const repeated = await save({...b,observedAt:iso(t0+7200000)}, true);
  assert.deepEqual(repeated.map(s=>s.points.length),[1,1,1]);
  const next = await save(sample(t0+30*86400000+1,5), true);
  assert.equal(next.length,1);
  assert.equal(next[0].points.length,1);
  assert.equal(next[0].events.length,0);
});
test('invalid history is not overwritten', async t => {
  const dir = await temp(t), file = path.join(dir,'usage','history.json');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file,'[{"provider":"other"}]');
  await assert.rejects(createHistory(dir)(sample(t0),true));
  assert.equal(await fs.readFile(file,'utf8'),'[{"provider":"other"}]');
});
test('Claude offer follows observation time, leaves quota intact and never affects other providers', () => {
  const start = Date.parse('2026-12-22T04:00:00+09:00'), end = Date.parse('2027-01-04T09:00:00+09:00');
  for (const time of [start-1,start,end-1,end]) {
    const r = formatUsage(sample(time,60,null,'claude'),time);
    assert.equal(r.providers[1].promotion?.consumptionRate, time>=start && time<end ? 0.5 : undefined);
    assert.equal(r.providers[1].limits[0].remainingPercent,40);
    assert.equal(sample(time).providers[0].promotion,undefined);
  }
});

test('expired offers disappear from the MCP response even with a cached value', () => {
  const end = Date.parse('2027-01-04T09:00:00+09:00');
  const p = formatUsage(sample(end-1000,60,null,'claude'),end).providers[1];
  assert.equal(p.promotion,undefined);
  assert.equal(p.limits[0].remainingPercent,40);
});
test('schedule drift, a long gap and small oscillations do not manufacture exact reset times', async t => {
  const H=3600000;
  assert.deepEqual(changes([[t0,0,t0+5*H],[t0+13*H,0,t0+18*H]],300),[]);
  assert.deepEqual(changes([[t0,40,t0+H],[t0+1.1*H,42,t0+3*H]],300),[]);
  assert.deepEqual(changes([[1,41,null],[2,40,null],[3,41,null],[4,40,null]],300),[]);
  assert.equal(changes([[1,1,null],[2,0,null]],300)[0].kind,'recovery');
  const save = createHistory(await temp(t));
  await save(sample(t0,60,t0+3*H));
  const [s] = await save(sample(t0+22*H,20,t0+24*H),true);
  assert.deepEqual(s.events,[{kind:'interval',from:t0,to:t0+22*H,at:t0+22*H,before:60,after:20}]);
});
test('old Claude snapshots cannot introduce a next-year reset into history', async t => {
  const save = createHistory(await temp(t));
  const [s] = await save(sample(t0,87,t0+365*86400000,'claude'),true);
  assert.deepEqual(s.points,[[t0,87,null]]);
});
