'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findClaude, parseReset, parseUsageText, parseOutput, createClaudeRefresh } = require('./claude-usage');
const { createDashboard } = require('./dashboard');

const NOW = Date.parse('2026-12-29T16:46:00Z'); // 12/30 01:46 JST
const RESULT = 'You are currently using your subscription to power your Claude Code usage\n\nCurrent session: 6% used · 25m of 5h · resets Dec 30, 6:20am (Asia/Tokyo)\nCurrent week (all models): 93% used · day 6 of 7 · resets Dec 31, 5am (Asia/Tokyo)';
const output = (o = {}) => JSON.stringify({ is_error: false, num_turns: 0, total_cost_usd: 0, usage: { output_tokens: 0 }, result: RESULT, ...o });
const tmpdir = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-usage-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('実際の出力から2つの枠を読む', () => {
  assert.deepEqual(parseOutput(output(), NOW).limits, [
    { id: 'five_hour', label: '5時間枠', usedPercent: 6, resetsAt: '2026-12-29T21:20:00.000Z', windowMinutes: 300 },
    { id: 'seven_day', label: '週間枠', usedPercent: 93, resetsAt: '2026-12-30T20:00:00.000Z', windowMinutes: 10080 }
  ]);
});
test('モデル別の枠と、リセット時刻が無い枠', () => {
  const l = parseUsageText('Current week (Fable): 0% used\nCurrent week (Opus): 12.5% used · resets Oct 4 at 1am (America/Los_Angeles)', Date.parse('2026-09-27T20:00:00Z'));
  assert.deepEqual(l.map(x => [x.id, x.label, x.usedPercent, x.resetsAt]), [
    ['seven_day_fable', '週間枠（Fable）', 0, null], ['seven_day_opus', '週間枠（Opus）', 12.5, '2026-10-04T08:00:00.000Z']]);
});
test('年またぎ・時刻だけ・12時・読めない表記', () => {
  assert.equal(parseReset('Jan 2, 5am (Asia/Tokyo)', Date.parse('2026-12-30T00:00:00Z')), '2027-01-01T20:00:00.000Z');
  assert.equal(parseReset('Dec 31, 11:30pm (Asia/Tokyo)', Date.parse('2026-12-31T16:00:00Z')), null);
  assert.equal(parseReset('12:05am (Asia/Tokyo)', NOW), '2026-12-30T15:05:00.000Z');
  assert.equal(parseReset('12pm (UTC)', NOW), '2026-12-30T12:00:00.000Z');
  assert.equal(parseReset('tomorrow', NOW), null);
  assert.equal(parseReset('Dec 31, 5am (No/Where)', NOW), null);
});
test('残量の無い出力（未ログインや別の版）は失敗にし、0%とみなさない', () => {
  assert.throws(() => parseOutput(output({ result: 'Total cost: $0.0000' }), NOW), /ログイン/);
  assert.throws(() => parseOutput('not json', NOW));
});
test('モデルへの問い合わせを検出したら、以後は呼ばない', async t => {
  let calls = 0; const logs = [];
  const refresh = createClaudeRefresh({ dataDir: tmpdir(t), find: () => 'x', exec: async () => { calls++; return output({ num_turns: 1 }); }, log: m => logs.push(m) });
  await assert.rejects(refresh()); await assert.rejects(refresh());
  assert.equal(calls, 1); assert.equal(logs.length, 1);
});
test('ダッシュボード：60秒は使い回し、失敗時は前回値、未導入なら保存済みの値', async t => {
  const dataDir = tmpdir(t); let clock = NOW, calls = 0, mode = 'ok';
  const refreshClaude = createClaudeRefresh({ dataDir, now: () => clock, log: () => {}, find: () => mode === 'none' ? null : 'x',
    exec: async () => { calls++; if (mode === 'fail') throw Error('x'); return output(); } });
  const d = createDashboard({ dataDir, refreshClaude, now: () => clock, readCodex: async () => { throw Error('skip'); } });
  const claude = async () => (await d.get()).providers[1];
  const [a] = await Promise.all([claude(), claude()]);
  assert.equal(calls, 1); assert.equal(a.status, 'ok'); assert.equal(a.stale, false); assert.equal(a.limits[1].usedPercent, 93);
  clock += 59_000; await claude(); assert.equal(calls, 1);
  mode = 'fail'; clock += 1_000; const b = await claude();
  assert.equal(calls, 2); assert.equal(b.status, 'error'); assert.equal(b.stale, true); assert.equal(b.limits[0].usedPercent, 6);
  mode = 'none'; clock += 60_000; const c = await claude();
  assert.equal(calls, 2); assert.equal(c.status, 'ok');
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'usage')), ['claude.json']);
});
test('実行ファイルの場所', () => {
  assert.equal(findClaude({ env: {}, home: '/h', platform: 'win32', exists: () => true }), path.join('/h', '.local', 'bin', 'claude.exe'));
  assert.equal(findClaude({ env: { CLAUDE_BIN: '/x/claude' }, exists: () => true }), '/x/claude');
  assert.equal(findClaude({ env: {}, home: '/h', exists: () => false }), null);
});

test('古い表示が11分経過しても翌年や翌日の予定にしない', () => {
  const at = Date.parse('2026-12-29T21:31:00Z');
  for (const text of ['Dec 30, 6:20am','6:20am']) {
    assert.equal(parseUsageText('Current session: 87% used · resets '+text+' (Asia/Tokyo)',at)[0].resetsAt,null);
  }
  assert.equal(parseUsageText('Current session: 0% used · resets Jan 1, 2am (Asia/Tokyo)',
    Date.parse('2026-12-31T14:00:00Z'))[0].resetsAt,'2026-12-31T17:00:00.000Z');
});
