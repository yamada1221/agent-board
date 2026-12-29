#!/usr/bin/env node
'use strict';
// Claude Code の statusLine として動き、利用枠（5時間枠・週間枠）の使用率だけを
// <データフォルダ>/usage/claude.json に保存する。
//
// - Claude Code が statusLine に渡す JSON の rate_limits.five_hour / seven_day だけを読む
//   https://code.claude.com/docs/en/statusline#rate-limit-usage
// - 保存するのは使用率・リセット時刻・観測時刻だけ。トークン、会話、受け取った JSON そのものは保存しない
// - rate_limits が無いとき（Free、セッションの最初の応答の前など）は書き込まず、前回の値をそのまま残す
// - 渡されていない枠は推測で作らない
// - モデルへの問い合わせはしない（Claude Code から渡されたデータを読むだけ）
//
// 使い方（~/.claude/settings.json の statusLine.command）:
//   node "C:/path/to/agent-board/usage-dashboard/claude-statusline.js"
// 既存の statusLine を残したいときは、`--` の後ろに元のコマンドを書く。
// 受け取った JSON を元のコマンドにそのまま渡し、その出力を表示する:
//   node ".../claude-statusline.js" -- powershell -NoProfile -File C:/Users/me/.claude/statusline.ps1
// `--data-dir=<フォルダ>` で保存先を指定できる（未指定なら AGENT_COMM_DATA_DIR、それも無ければ ~/.agent-communication-mcp）

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const WINDOWS = [
  { key: 'five_hour', id: 'five_hour', label: '5時間枠', windowMinutes: 300 },
  { key: 'seven_day', id: 'seven_day', label: '週間枠', windowMinutes: 10080 },
];
// 同じ値を短い間隔で何度も書かない（statusLine はやり取りのたびに動くため）
const REWRITE_SAME_MS = 15_000;
const STDIN_TIMEOUT_MS = 3_000;
const CHAIN_TIMEOUT_MS = 5_000;
const MAX_INPUT_BYTES = 5 * 1024 * 1024;

function ownArgs(argv) {
  const i = argv.indexOf('--');
  return i >= 0 ? argv.slice(0, i) : argv;
}

function dataDir(argv = process.argv.slice(2), env = process.env) {
  const arg = ownArgs(argv).find(a => a.startsWith('--data-dir='));
  if (arg) return arg.slice('--data-dir='.length);
  return env.AGENT_COMM_DATA_DIR || path.join(os.homedir(), '.agent-communication-mcp');
}

function usageFile(dir) {
  return path.join(dir, 'usage', 'claude.json');
}

// resets_at は Unix 秒。読めなければ null（推測しない）
function isoFromEpochSeconds(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null;
  const d = new Date(v * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * statusLine の入力から、保存する形のデータを作る。使える枠が1つも無ければ null。
 * 入力のうち rate_limits.five_hour / seven_day の used_percentage と resets_at しか見ない。
 */
function extractSnapshot(input, now = new Date()) {
  const rl = input && typeof input === 'object' ? input.rate_limits : null;
  if (!rl || typeof rl !== 'object' || Array.isArray(rl)) return null;
  const limits = [];
  for (const w of WINDOWS) {
    const src = rl[w.key];
    if (!src || typeof src !== 'object') continue;
    const used = src.used_percentage;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) continue;
    limits.push({
      id: w.id,
      label: w.label,
      usedPercent: Math.round(used * 10) / 10,
      resetsAt: isoFromEpochSeconds(src.resets_at),
      windowMinutes: w.windowMinutes,
    });
  }
  if (!limits.length) return null;
  return { provider: 'claude', observedAt: new Date(now).toISOString(), limits };
}

function readExisting(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function sameLimits(a, b) {
  return !!a && Array.isArray(a.limits) && JSON.stringify(a.limits) === JSON.stringify(b.limits);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 同じフォルダに一時ファイルを書いてから置き換える。複数の Claude Code が同時に動いても
// 一時ファイル名が重ならないようにし、Windows で相手が開いていて置き換えに失敗したときは少し待って再試行する
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' });
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return; } catch (e) {
        if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        sleepSync(20 * (i + 1));
      }
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

/**
 * 入力を見て、必要なら claude.json を書く。戻り値は 'written' | 'unchanged' | 'kept'。
 * 'kept' は使える枠が無かったので前回の値を残したという意味。
 */
function saveUsage(input, { dir, now = new Date() } = {}) {
  const snap = extractSnapshot(input, now);
  if (!snap) return 'kept';
  const file = usageFile(dir);
  const prev = readExisting(file);
  if (sameLimits(prev, snap)) {
    const prevAt = Date.parse(prev.observedAt);
    if (Number.isFinite(prevAt) && new Date(now) - prevAt >= 0 && new Date(now) - prevAt < REWRITE_SAME_MS) {
      return 'unchanged';
    }
  }
  writeAtomic(file, JSON.stringify(snap, null, 2) + '\n');
  return 'written';
}

function fmtPercent(v) {
  return (Number.isInteger(v) ? String(v) : v.toFixed(1)) + '%';
}

// 既存の statusLine が無いときに表示する短い1行
function defaultLine(input) {
  const parts = [];
  const model = input && input.model && typeof input.model.display_name === 'string' ? input.model.display_name : '';
  if (model) parts.push(`[${model.slice(0, 40)}]`);
  const snap = extractSnapshot(input);
  if (snap) {
    const short = { five_hour: '5h', seven_day: '週' };
    parts.push(snap.limits.map(l => `${short[l.id]} ${fmtPercent(l.usedPercent)}`).join(' · '));
  }
  return parts.join(' ') || 'Claude';
}

function readStdin(stream = process.stdin, timeoutMs = STDIN_TIMEOUT_MS) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.removeAllListeners('data');
      // 入力が閉じられないまま時間切れになっても、プロセスが残らないようにする
      try { stream.destroy(); } catch {}
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    stream.on('data', c => {
      size += c.length;
      if (size > MAX_INPUT_BYTES) return finish();
      chunks.push(c);
    });
    stream.on('end', finish);
    stream.on('error', finish);
  });
}

// 既存の statusLine コマンドに、受け取った入力をそのまま渡して出力を返す。
// `--` の後ろが1つ（引用符でくくった1つのコマンド）ならシェルで、複数ならそのまま引数として起動する
function runChained(args, raw, timeoutMs = CHAIN_TIMEOUT_MS) {
  return new Promise(resolve => {
    let out = '';
    let child;
    const opts = { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true };
    try {
      child = args.length === 1
        ? spawn(args[0], { ...opts, shell: true })
        : spawn(args[0], args.slice(1), opts);
    } catch { return resolve(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on('data', c => { out += c; });
    let failed = false;
    child.on('error', () => { failed = true; });
    // 起動できなかった、または何も出さずに失敗したときは null（こちらの1行を出す）
    child.on('close', code => {
      clearTimeout(timer);
      resolve(failed || (code !== 0 && out === '') ? null : out);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(raw);
  });
}

function chainedCommand(argv) {
  const i = argv.indexOf('--');
  return i >= 0 ? argv.slice(i + 1).filter(a => a !== '') : [];
}

async function main(argv = process.argv.slice(2)) {
  const raw = await readStdin();
  let input = null;
  try { input = JSON.parse(raw); } catch {}
  try {
    if (input) saveUsage(input, { dir: dataDir(argv) });
  } catch (e) {
    // 保存に失敗しても statusLine の表示は止めない（理由だけ stderr に出す。claude --debug で見られる）
    process.stderr.write(`claude-statusline: 使用量を保存できませんでした: ${e && e.code || e && e.message || e}\n`);
  }
  const chained = chainedCommand(argv);
  if (chained.length) {
    const out = await runChained(chained, raw);
    if (out != null) { process.stdout.write(out); return; }
  }
  process.stdout.write(defaultLine(input) + '\n');
}

if (require.main === module) {
  main().catch(() => process.stdout.write('Claude\n'));
}

module.exports = { extractSnapshot, saveUsage, usageFile, dataDir, defaultLine, runChained, chainedCommand, writeAtomic };
