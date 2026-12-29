'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { normalizeSnapshot, createDashboard } = require('./dashboard');
const snapshot = (provider, t, reset = t + 3600_000) => ({
  provider, observedAt: new Date(t).toISOString(),
  limits: [{id:'test',label:'Test',usedPercent:25,resetsAt:new Date(reset).toISOString(),windowMinutes:300}]
});
test('expired windows and stale observations are explicitly marked', () => {
  const t = Date.now();
  const s = normalizeSnapshot(snapshot('codex',t-600_000,t-1000),'codex',t);
  assert.equal(s.stale,true); assert.equal(s.limits[0].expired,true);
  assert.equal(s.limits[0].usedPercent,25);
});
test('invalid or unknown quota values are not interpreted as zero', () => {
  const t = Date.now(), s = snapshot('codex',t);
  s.limits[0].usedPercent = null;
  assert.throws(()=>normalizeSnapshot(s,'codex',t));
});
test('deduplicates reads, retains last Codex result on failure and reads Claude independently', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'board-usage-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await fs.mkdir(path.join(dir,'usage'));
  let clock=Date.now(), calls=0, fail=false;
  await fs.writeFile(path.join(dir,'usage','claude.json'),JSON.stringify(snapshot('claude',clock)));
  const d = createDashboard({dataDir:dir,now:()=>clock,readCodex:async()=>{calls++;if(fail)throw Error('private');return snapshot('codex',clock);}});
  const [a,b] = await Promise.all([d.get(),d.get()]);
  assert.equal(calls,1);assert.deepEqual(a,b);
  assert.equal(a.providers[1].status,'ok');
  fail=true;clock+=60_000;
  const c=await d.get();assert.equal(calls,2);
  assert.equal(c.providers[0].status,'error');assert.equal(c.providers[0].stale,true);
  assert.equal(c.providers[0].limits[0].usedPercent,25);
  assert.equal(JSON.stringify(c).includes('private'),false);
  await fs.unlink(path.join(dir,'usage','claude.json'));
  assert.equal((await d.get()).providers[1].status,'unavailable');
});
test('reads Muse snapshot file independently, including additional tokens', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'board-usage-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await fs.mkdir(path.join(dir,'usage'));
  const clock=Date.now();
  const muse = { ...snapshot('muse',clock), additionalTokensRemaining: 1_000_000_000 };
  await fs.writeFile(path.join(dir,'usage','muse.json'),JSON.stringify(muse));
  const d = createDashboard({dataDir:dir,now:()=>clock,readCodex:async()=>{throw Error('skip');}});
  const r = await d.get();
  assert.deepEqual(r.providers.map(p=>p.provider),['codex','claude','muse']);
  assert.equal(r.providers[2].status,'ok');
  assert.equal(r.providers[2].additionalTokensRemaining,1_000_000_000);
  // 壊れたファイルや provider 違いは未取得（0%と解釈しない）
  await fs.writeFile(path.join(dir,'usage','muse.json'),JSON.stringify(snapshot('claude',clock)));
  assert.equal((await d.get()).providers[2].status,'unavailable');
});
