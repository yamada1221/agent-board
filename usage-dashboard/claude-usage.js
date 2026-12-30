'use strict';
// ターミナル版 Claude Code の /usage を画面なしで呼び、Claude の残り使用量を
// <データフォルダ>/usage/claude.json に保存する。
//   claude -p "/usage" --output-format json
// /usage は Claude Code の中だけで答えが出るコマンドで、モデルへの問い合わせはしない。
// 将来の版で問い合わせが発生するようになった場合は、それを検出して以後の取得をやめる。
// 保存するのは使用率・リセット時刻・取得時刻だけ。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const ARGS = ['-p', '/usage', '--output-format', 'json', '--no-session-persistence'];
const TIMEOUT_MS = 20_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_MS = 24 * 3600_000;

// CLAUDE_BIN があればそれを、なければ公式インストーラーの置き場所を使う。無ければ null
function findClaude({ env = process.env, home = os.homedir(), platform = process.platform, exists = fs.existsSync } = {}) {
  const file = env.CLAUDE_BIN || path.join(home, '.local', 'bin', platform === 'win32' ? 'claude.exe' : 'claude');
  return exists(file) ? file : null;
}

// タイムゾーン付きの現地時刻を UTC のミリ秒にする
function zonedToUtc(y, mo, d, h, mi, timeZone) {
  const wall = Date.UTC(y, mo, d, h, mi);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const offset = (t) => {
    const p = Object.fromEntries(fmt.formatToParts(t).map(x => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
  };
  const first = wall - offset(wall);
  return wall - offset(first); // 夏時間の境目のために、求めた時刻でもう一度ずれを確かめる
}

// 例: "Dec 30, 6:20am (Asia/Tokyo)" / "Oct 4 at 1am (America/Los_Angeles)" / "3:59pm (Asia/Tokyo)"
// 年は書かれていないので、いまから見て次に来る日時とみなす。読めなければ null（推測で補わない）
function parseReset(text, now, windowMinutes = 10080) {
  const m = /^(?:([A-Z][a-z]{2}) (\d{1,2})(?:,| at) )?(\d{1,2})(?::(\d{2}))?(am|pm) \(([^)]+)\)$/.exec(text.trim());
  if (!m) return null;
  const hour = Number(m[3]) % 12 + (m[5] === 'pm' ? 12 : 0), minute = Number(m[4] || 0);
  try {
    const candidates = [];
    if (m[1]) {
      const month = MONTHS.indexOf(m[1]);
      if (month < 0) return null;
      const year = new Date(now).getUTCFullYear();
      for (const y of [year - 1, year, year + 1]) candidates.push(zonedToUtc(y, month, Number(m[2]), hour, minute, m[6]));
    } else {
      for (const add of [-1, 0, 1, 2]) {
        const d = new Date(now + add * DAY_MS);
        candidates.push(zonedToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute, m[6]));
      }
    }
    // リセット直後に少し古い表示が返ることがあるので、10分前までは過ぎた時刻も認める
    // 予定を過ぎた直後の表示を翌日・翌年の予定として採用しない。
    const t = candidates.find(c => c >= now - 10 * 60_000 && c <= now + (windowMinutes + 10) * 60_000);
    return t === undefined ? null : new Date(t).toISOString();
  } catch { return null; }
}

// /usage の本文から枠を取り出す
function parseUsageText(text, now = Date.now()) {
  const limits = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^Current (session|week)(?: \(([^)]+)\))?: (\d+(?:\.\d+)?)% used(.*)$/.exec(line.trim());
    if (!m) continue;
    const usedPercent = Number(m[3]);
    if (usedPercent > 100) continue;
    const reset = /resets (.+)$/.exec(m[4]);
    const session = m[1] === 'session';
    const windowMinutes = session ? 300 : 10080;
    const model = !session && m[2] && m[2] !== 'all models' ? m[2] : null;
    limits.push({
      id: session ? 'five_hour' : 'seven_day' + (model ? '_' + model.toLowerCase().replace(/[^a-z0-9]+/g, '_') : ''),
      label: session ? '5時間枠' : '週間枠' + (model ? `（${model}）` : ''),
      usedPercent,
      resetsAt: reset ? parseReset(reset[1], now, windowMinutes) : null,
      windowMinutes
    });
  }
  return limits;
}

class ModelCalled extends Error {}

function parseOutput(stdout, now = Date.now()) {
  let r;
  try { r = JSON.parse(stdout); } catch { throw new Error('Claude Code の出力を読めませんでした'); }
  if (r.num_turns > 0 || r.total_cost_usd > 0 || r.usage?.output_tokens > 0) {
    throw new ModelCalled('/usage でモデルへの問い合わせが発生したため、自動取得をやめました');
  }
  const limits = parseUsageText(r.result, now);
  if (r.is_error || !limits.length) throw new Error('残量が出力にありません（Claude Code のログインと版を確認してください）');
  return { provider: 'claude', observedAt: new Date(now).toISOString(), limits };
}

function run(file, cwd) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, ARGS, { cwd, timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8' },
      (e, stdout) => e ? reject(new Error(e.killed ? 'Claude Code の応答が時間内に返りませんでした' : 'Claude Code を実行できませんでした')) : resolve(stdout));
    child.stdin?.on('error', () => {});
    child.stdin?.end(); // 入力待ちをさせない
  });
}

function save(dataDir, snapshot) {
  const file = path.join(dataDir, 'usage', 'claude.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error('使用量を保存できませんでした（' + (e.code || 'error') + '）');
  }
}

/**
 * 取得処理を作る。返す関数は、取得して保存できたら true、
 * Claude Code が入っていなければ false（保存済みの値だけを使う）、失敗したら例外。
 */
function createClaudeRefresh({ dataDir, find = findClaude, exec = run, now = Date.now, log = console.log } = {}) {
  let stopped = null, lastError = null;
  return async () => {
    if (stopped) throw stopped;
    const file = find();
    if (!file) return false;
    try {
      save(dataDir, parseOutput(await exec(file, dataDir), now()));
      lastError = null;
      return true;
    } catch (e) {
      if (e instanceof ModelCalled) stopped = e;
      if (e.message !== lastError) log('Claude使用量: ' + e.message); // 同じ失敗を何度も記録しない
      lastError = e.message;
      throw e;
    }
  };
}

module.exports = { ARGS, findClaude, parseReset, parseUsageText, parseOutput, createClaudeRefresh, run };
