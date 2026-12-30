'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { readCodexUsage } = require('./codex');
// https://support.claude.com/en/articles/19096155-holiday-2026-usage-promotion
// Eligible accounts accrue new usage at half rate. Previously used % stays intact.
const CLAUDE_OFFER = {
  start: '2026-12-21T19:00:00Z', end: '2027-01-04T00:00:00Z', consumptionRate: 0.5
};
const FRESH_MS = 5 * 60_000;
const POLL_MS = 60_000;
function normalizeSnapshot(raw, provider, now = Date.now()) {
  if (!raw || raw.provider !== provider || !Array.isArray(raw.limits)) throw new Error('invalid snapshot');
  const observed = Date.parse(raw.observedAt);
  if (!Number.isFinite(observed) || observed > now + 60_000) throw new Error('invalid time');
  const limits = raw.limits.slice(0, 100).filter(l => l && typeof l.id === 'string' && typeof l.usedPercent === 'number' && Number.isFinite(l.usedPercent) && l.usedPercent >= 0 && l.usedPercent <= 100).map(l => {
    let reset = typeof l.resetsAt === 'string' ? Date.parse(l.resetsAt) : NaN;
    // Older /usage snapshots may have rolled a stale reset into the next year.
    if (provider === 'claude' && Number.isFinite(l.windowMinutes) && l.windowMinutes > 0 &&
        reset - observed > (l.windowMinutes + 10) * 60_000) reset = NaN;
    return { id: l.id.slice(0,120), label: String(l.label || l.id).slice(0,120), usedPercent: l.usedPercent,
      resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
      windowMinutes: Number.isFinite(l.windowMinutes) && l.windowMinutes > 0 ? l.windowMinutes : null,
      expired: Number.isFinite(reset) && reset <= now };
  });
  if (!limits.length) throw new Error('no quota windows');
  return { provider, observedAt: new Date(observed).toISOString(), limits, stale: now - observed > FRESH_MS,
    ...(provider === 'claude' && Math.min(observed, now) >= Date.parse(CLAUDE_OFFER.start) &&
        Math.max(observed, now) < Date.parse(CLAUDE_OFFER.end)
      ? { promotion: CLAUDE_OFFER } : {}),
    ...(provider === 'codex' && Number.isSafeInteger(raw.resetCreditsAvailable) && raw.resetCreditsAvailable >= 0
      ? { resetCreditsAvailable: raw.resetCreditsAvailable } : {}),
    ...(provider === 'muse' && Number.isSafeInteger(raw.additionalTokensRemaining) && raw.additionalTokensRemaining >= 0
      ? { additionalTokensRemaining: raw.additionalTokensRemaining } : {}) };
}
// refreshClaude: Claude の使用量を取得して usage/claude.json に保存する関数（省略時は保存済みの値を読むだけ）
function createDashboard({ dataDir, readCodex = readCodexUsage, refreshClaude, now = Date.now } = {}) {
  let codex = null, attempt = -Infinity, pending = null, failed = false;
  // Claude / Muse は取得処理が書く usage/<provider>.json を読むだけ。
  // ファイルが無い・壊れている・値が不正なら未取得（0%と解釈しない）。
  const readSnapshotFile = provider => async () => {
    try {
      const raw = await fs.readFile(path.join(dataDir, 'usage', provider + '.json'), 'utf8');
      return { ...normalizeSnapshot(JSON.parse(raw), provider, now()), status: 'ok' };
    } catch { return { provider, status: 'unavailable', limits: [] }; }
  };
  const readClaudeFile = readSnapshotFile('claude');
  let claudeAttempt = -Infinity, claudePending = null, claudeFailed = false;
  async function readClaude() {
    if (refreshClaude && !claudePending && now() - claudeAttempt >= POLL_MS) {
      claudeAttempt = now();
      claudePending = Promise.resolve().then(refreshClaude).then(() => { claudeFailed = false; })
        .catch(() => { claudeFailed = true; }).finally(() => { claudePending = null; });
    }
    if (claudePending) await claudePending;
    const s = await readClaudeFile();
    return claudeFailed && s.status === 'ok' ? { ...s, status: 'error', stale: true } : s;
  }
  const readMuse = readSnapshotFile('muse');
  async function updateCodex() {
    if (!pending && now() - attempt >= POLL_MS) {
      attempt = now();
      pending = Promise.resolve().then(() => readCodex()).then(raw => {
        normalizeSnapshot(raw, 'codex', now()); codex = raw; failed = false;
      }).catch(() => { failed = true; }).finally(() => { pending = null; });
    }
    if (pending) await pending;
    if (!codex) return { provider: 'codex', status: 'unavailable', limits: [] };
    try {
      const s = normalizeSnapshot(codex, 'codex', now());
      return { ...s, stale: s.stale || failed, status: failed ? 'error' : 'ok' };
    } catch { return { provider: 'codex', status: 'unavailable', limits: [] }; }
  }
  return { async get() {
    const providers = await Promise.all([updateCodex(), readClaude(), readMuse()]);
    return { providers, observedAt: new Date(now()).toISOString() };
  } };
}
module.exports = { CLAUDE_OFFER, normalizeSnapshot, createDashboard };
