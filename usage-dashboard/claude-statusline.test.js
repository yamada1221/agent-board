'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { extractSnapshot, saveUsage, usageFile, dataDir, defaultLine, chainedCommand } = require('./claude-statusline');
const setup = require('./claude-setup');

const SCRIPT = path.join(__dirname, 'claude-statusline.js');
const NOW = new Date('2026-12-29T12:00:00Z');

// Claude Code が statusLine に渡す JSON の例（公式ドキュメントの形）
const input = (rateLimits) => ({
  session_id: 'secret-session',
  transcript_path: '/home/me/.claude/projects/x/secret.jsonl',
  model: { id: 'claude-x', display_name: 'Opus' },
  cost: { total_cost_usd: 1.23 },
  context_window: { total_input_tokens: 9999, used_percentage: 12 },
  ...(rateLimits === undefined ? {} : { rate_limits: rateLimits }),
});
const BOTH = {
  five_hour: { used_percentage: 23.5, resets_at: Date.parse('2026-12-29T16:00:00Z') / 1000 },
  seven_day: { used_percentage: 42, resets_at: Date.parse('2027-01-03T16:00:00Z') / 1000 },
};

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('5時間枠と週間枠を決めた形にする', () => {
  assert.deepEqual(extractSnapshot(input(BOTH), NOW), {
    provider: 'claude',
    observedAt: '2026-12-29T12:00:00.000Z',
    limits: [
      { id: 'five_hour', label: '5時間枠', usedPercent: 23.5, resetsAt: '2026-12-29T16:00:00.000Z', windowMinutes: 300 },
      { id: 'seven_day', label: '週間枠', usedPercent: 42, resetsAt: '2027-01-03T16:00:00.000Z', windowMinutes: 10080 },
    ],
  });
});

test('rate_limits が無い（Free・最初の応答の前）ときは何も作らない', () => {
  assert.equal(extractSnapshot(input(undefined), NOW), null);
  assert.equal(extractSnapshot(input(null), NOW), null);
  assert.equal(extractSnapshot(input({}), NOW), null);
  assert.equal(extractSnapshot(null, NOW), null);
});

test('渡された枠だけを保存し、無い枠や読めない値は推測しない', () => {
  const s = extractSnapshot(input({
    five_hour: { used_percentage: 10 },
    seven_day: { used_percentage: null, resets_at: 1798977600 },
    spend_limit: { used_percentage: 50, resets_at: 1798977600 },
    unknown: { used_percentage: 5 },
  }), NOW);
  assert.deepEqual(s.limits, [{ id: 'five_hour', label: '5時間枠', usedPercent: 10, resetsAt: null, windowMinutes: 300 }]);
  for (const bad of [-1, 101, NaN, '20', Infinity]) {
    assert.equal(extractSnapshot(input({ five_hour: { used_percentage: bad } }), NOW), null, String(bad));
  }
  assert.equal(extractSnapshot(input({ five_hour: { used_percentage: 0, resets_at: 'tomorrow' } }), NOW).limits[0].resetsAt, null);
});

test('保存するのは使用率と時刻だけ（トークン・会話・生のJSONは保存しない）', t => {
  const dir = tmpDir(t);
  assert.equal(saveUsage(input(BOTH), { dir, now: NOW }), 'written');
  const text = fs.readFileSync(usageFile(dir), 'utf8');
  for (const s of ['secret', 'session', 'transcript', 'tokens', '9999', 'cost', 'Opus']) {
    assert.equal(text.includes(s), false, s);
  }
  const saved = JSON.parse(text);
  assert.deepEqual(Object.keys(saved).sort(), ['limits', 'observedAt', 'provider']);
  for (const l of saved.limits) assert.deepEqual(Object.keys(l).sort(), ['id', 'label', 'resetsAt', 'usedPercent', 'windowMinutes']);
});

test('取れないときは前回の値を残す', t => {
  const dir = tmpDir(t);
  saveUsage(input(BOTH), { dir, now: NOW });
  const before = fs.readFileSync(usageFile(dir), 'utf8');
  const later = new Date(NOW.getTime() + 3600_000);
  assert.equal(saveUsage(input(undefined), { dir, now: later }), 'kept');
  assert.equal(saveUsage(input({ five_hour: { used_percentage: 'x' } }), { dir, now: later }), 'kept');
  assert.equal(fs.readFileSync(usageFile(dir), 'utf8'), before);
});

test('同じ値はすぐには書き直さず、時間がたつか値が変われば書き直す', t => {
  const dir = tmpDir(t);
  saveUsage(input(BOTH), { dir, now: NOW });
  assert.equal(saveUsage(input(BOTH), { dir, now: new Date(NOW.getTime() + 5_000) }), 'unchanged');
  assert.equal(saveUsage(input(BOTH), { dir, now: new Date(NOW.getTime() + 20_000) }), 'written');
  assert.equal(JSON.parse(fs.readFileSync(usageFile(dir), 'utf8')).observedAt, '2026-12-29T12:00:20.000Z');
  const changed = { ...BOTH, five_hour: { ...BOTH.five_hour, used_percentage: 24 } };
  assert.equal(saveUsage(input(changed), { dir, now: new Date(NOW.getTime() + 21_000) }), 'written');
});

test('一時ファイルを残さず置き換え、壊れた前回ファイルも上書きできる', t => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, 'usage'));
  fs.writeFileSync(usageFile(dir), '{壊れた');
  assert.equal(saveUsage(input(BOTH), { dir, now: NOW }), 'written');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'usage')), ['claude.json']);
  assert.equal(JSON.parse(fs.readFileSync(usageFile(dir), 'utf8')).provider, 'claude');
});

test('保存先は --data-dir、AGENT_COMM_DATA_DIR、ホームの順', () => {
  assert.equal(dataDir(['--data-dir=/x'], { AGENT_COMM_DATA_DIR: '/y' }), '/x');
  assert.equal(dataDir([], { AGENT_COMM_DATA_DIR: '/y' }), '/y');
  assert.equal(dataDir([], {}), path.join(os.homedir(), '.agent-communication-mcp'));
  // `--` の後ろ（元のstatusLineコマンドの引数）は保存先として読まない
  assert.equal(dataDir(['--', 'cmd', '--data-dir=/z'], {}), path.join(os.homedir(), '.agent-communication-mcp'));
  assert.deepEqual(chainedCommand(['--data-dir=/x', '--', 'a', 'b c']), ['a', 'b c']);
  assert.deepEqual(chainedCommand(['--data-dir=/x']), []);
});

test('表示する1行は短く、枠が無いときはモデル名だけ', () => {
  assert.equal(defaultLine(input(BOTH)), '[Opus] 5h 23.5% · 週 42%');
  assert.equal(defaultLine(input(undefined)), '[Opus]');
  assert.equal(defaultLine(null), 'Claude');
});

// 実際に statusLine として起動したときの動き
function run(args, stdin, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    input: stdin, encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, ...env },
  });
}

test('statusLineとして起動すると保存して1行表示する', t => {
  const dir = tmpDir(t);
  const r = run([], JSON.stringify(input(BOTH)), { AGENT_COMM_DATA_DIR: dir });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '[Opus] 5h 23.5% · 週 42%\n');
  assert.equal(JSON.parse(fs.readFileSync(usageFile(dir), 'utf8')).limits.length, 2);
});

test('壊れた入力や保存の失敗でも表示は止めない', t => {
  const dir = tmpDir(t);
  const r1 = run([], 'not json', { AGENT_COMM_DATA_DIR: dir });
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout, 'Claude\n');
  assert.equal(fs.existsSync(path.join(dir, 'usage')), false);
  // 保存先がファイルで、フォルダを作れない
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, '');
  const r2 = run([`--data-dir=${blocker}`], JSON.stringify(input(BOTH)));
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout, '[Opus] 5h 23.5% · 週 42%\n');
  assert.match(r2.stderr, /保存できませんでした/);
});

test('既存のstatusLineを -- の後ろに書くと、入力をそのまま渡してその出力を表示する', t => {
  const dir = tmpDir(t);
  const echo = path.join(dir, 'echo.js');
  fs.writeFileSync(echo, "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log('mine:'+JSON.parse(s).model.display_name+':'+process.argv[2]))");
  const r = run([`--data-dir=${dir}`, '--', process.execPath, echo, 'a b'], JSON.stringify(input(BOTH)));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, 'mine:Opus:a b\n');
  assert.equal(fs.existsSync(usageFile(dir)), true);
  // 元のコマンドが起動できないときは、こちらの1行を出す
  const r2 = run([`--data-dir=${dir}`, '--', path.join(dir, 'no-such-command')], JSON.stringify(input(BOTH)));
  assert.equal(r2.stdout, '[Opus] 5h 23.5% · 週 42%\n');
});

// ---- セットアップ ----

test('セットアップ: statusLineが無ければ追加し、元のファイルの控えを残す', t => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ model: 'opus', env: { A: '1' } }, null, 2));
  const r = setup.apply(file, { script: 'C:\\Users\\me\\agent-board\\usage-dashboard\\claude-statusline.js', now: NOW });
  assert.equal(r.added, true);
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.model, 'opus');
  assert.deepEqual(s.env, { A: '1' });
  assert.deepEqual(s.statusLine, { type: 'command', command: 'node "C:/Users/me/agent-board/usage-dashboard/claude-statusline.js"' });
  assert.deepEqual(JSON.parse(fs.readFileSync(r.backup, 'utf8')), { model: 'opus', env: { A: '1' } });
  // 2回目は何もしない
  assert.equal(setup.apply(file).state, 'ours');
});

test('セットアップ: 設定ファイルが無ければ作る', t => {
  const file = path.join(tmpDir(t), 'sub', 'settings.json');
  const r = setup.apply(file, { script: '/opt/board/usage-dashboard/claude-statusline.js' });
  assert.equal(r.added, true);
  assert.equal(r.backup, null);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).statusLine.command, 'node "/opt/board/usage-dashboard/claude-statusline.js"');
});

test('セットアップ: 既存のstatusLineや読めない設定は書き換えない', t => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'settings.json');
  const original = JSON.stringify({ statusLine: { type: 'command', command: '~/.claude/statusline.sh' } });
  fs.writeFileSync(file, original);
  assert.equal(setup.apply(file).state, 'other');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  fs.writeFileSync(file, '{ "a": 1, // comment\n}');
  assert.equal(setup.apply(file).state, 'invalid');
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "a": 1, // comment\n}');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('セットアップ: 確認だけのときは何も変えない', t => {
  const dir = tmpDir(t);
  const lines = [];
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; });
  assert.equal(setup.main([], l => lines.push(l)).state, 'missing');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.match(lines.join('\n'), /--apply/);
});

// 共通ダッシュボード（PR #2 の usage-dashboard/dashboard.js）がある場合は、その読み込み処理で読めることも確かめる
let dashboard = null;
try { dashboard = require('./dashboard'); } catch {}
test('共通ダッシュボードの読み込み処理で読める', { skip: !dashboard && 'dashboard.js がまだ無い' }, async t => {
  const dir = tmpDir(t);
  saveUsage(input(BOTH), { dir, now: new Date() });
  const d = dashboard.createDashboard({ dataDir: dir, readCodex: async () => { throw new Error('skip'); } });
  const claude = (await d.get()).providers.find(p => p.provider === 'claude');
  assert.equal(claude.status, 'ok');
  assert.deepEqual(claude.limits.map(l => [l.id, l.usedPercent, l.windowMinutes]), [['five_hour', 23.5, 300], ['seven_day', 42, 10080]]);
});
