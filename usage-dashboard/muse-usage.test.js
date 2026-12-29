'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateMuseSnapshot, saveMuseUsage, usageFile } = require('./muse-usage');

const NOW = Date.parse('2026-12-29T13:00:00Z');
const good = () => ({
  provider: 'muse',
  observedAt: '2026-12-29T12:59:00.000Z',
  limits: [
    { id: 'weekly_free', label: '無料週間枠', usedPercent: 47, resetsAt: '2026-12-31T15:14:00.000Z', windowMinutes: 10080 },
    { id: 'additional_tokens', label: '追加トークン', usedPercent: 0, resetsAt: null, windowMinutes: null },
  ],
  additionalTokensRemaining: 1_000_000_000,
});

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('正しいスナップショットをそのままの形で受け付ける', () => {
  assert.deepEqual(validateMuseSnapshot(good(), NOW), good());
});

test('provider が muse 以外・余分な項目・秘密らしい項目は拒否する', () => {
  assert.throws(() => validateMuseSnapshot({ ...good(), provider: 'claude' }, NOW));
  assert.throws(() => validateMuseSnapshot({ ...good(), token: 'secret' }, NOW));
  const s = good(); s.limits[0].conversation = 'x';
  assert.throws(() => validateMuseSnapshot(s, NOW));
});

test('使用率の範囲外・文字列・枠なし・重複idは拒否する（推測しない）', () => {
  for (const usedPercent of [-1, 101, NaN, '47', null]) {
    const s = good(); s.limits[0].usedPercent = usedPercent;
    assert.throws(() => validateMuseSnapshot(s, NOW), String(usedPercent));
  }
  assert.throws(() => validateMuseSnapshot({ ...good(), limits: [] }, NOW));
  const dup = good(); dup.limits[1].id = 'weekly_free';
  assert.throws(() => validateMuseSnapshot(dup, NOW));
});

test('観測時刻が未来すぎる・古すぎる・リセットが先すぎるものは拒否する', () => {
  assert.throws(() => validateMuseSnapshot({ ...good(), observedAt: '2026-12-29T14:00:00Z' }, NOW));
  assert.throws(() => validateMuseSnapshot({ ...good(), observedAt: '2026-01-01T00:00:00Z' }, NOW));
  const s = good(); s.limits[0].resetsAt = '2030-01-01T00:00:00Z';
  assert.throws(() => validateMuseSnapshot(s, NOW));
  assert.throws(() => validateMuseSnapshot({ ...good(), observedAt: 'tomorrow' }, NOW));
});

test('追加トークン残量は0以上の整数だけ', () => {
  assert.throws(() => validateMuseSnapshot({ ...good(), additionalTokensRemaining: -1 }, NOW));
  assert.throws(() => validateMuseSnapshot({ ...good(), additionalTokensRemaining: 1.5 }, NOW));
  const s = good(); delete s.additionalTokensRemaining;
  assert.equal(validateMuseSnapshot(s, NOW).additionalTokensRemaining, undefined);
});

test('原子的に保存し、一時ファイルを残さない', t => {
  const dir = tmpDir(t);
  const r = saveMuseUsage(dir, good(), NOW);
  assert.equal(r.written, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(usageFile(dir), 'utf8')), good());
  assert.deepEqual(fs.readdirSync(path.join(dir, 'usage')), ['muse.json']);
});

test('古い観測時刻の再送では新しい値を上書きしない', t => {
  const dir = tmpDir(t);
  saveMuseUsage(dir, good(), NOW);
  const older = good();
  older.observedAt = '2026-12-29T12:00:00.000Z';
  older.limits[0].usedPercent = 10;
  const r = saveMuseUsage(dir, older, NOW);
  assert.equal(r.written, false);
  assert.equal(JSON.parse(fs.readFileSync(usageFile(dir), 'utf8')).limits[0].usedPercent, 47);
});

test('壊れた前回ファイルは上書きできる', t => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, 'usage'));
  fs.writeFileSync(usageFile(dir), '{壊れた');
  assert.equal(saveMuseUsage(dir, good(), NOW).written, true);
  assert.equal(JSON.parse(fs.readFileSync(usageFile(dir), 'utf8')).provider, 'muse');
});
