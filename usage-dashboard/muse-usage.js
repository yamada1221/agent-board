'use strict';
// Muse（別VM）から MCP 経由で受け取った使用量スナップショットを検証し、
// <データフォルダ>/usage/muse.json に原子的に保存する。
// 保存するのは使用率・リセット時刻・観測時刻・追加トークン残量だけ。
// 認証情報、会話、受け取った生データの余分な項目は保存しない（余分な項目は拒否する）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_LIMITS = 10;
const MAX_FUTURE_MS = 60_000;          // 観測時刻が未来すぎるものは拒否
const MAX_AGE_MS = 30 * 24 * 3600_000; // 観測時刻が古すぎるものは拒否
const MAX_RESET_AHEAD_MS = 366 * 24 * 3600_000;
const TOP_KEYS = new Set(['provider', 'observedAt', 'limits', 'additionalTokensRemaining']);
const LIMIT_KEYS = new Set(['id', 'label', 'usedPercent', 'resetsAt', 'windowMinutes']);

function invalid(message) {
  return Object.assign(new Error(message), { code: -32602 });
}

function parseTime(value, name) {
  if (typeof value !== 'string') throw invalid(`${name} は ISO 8601 の日時文字列で指定してください`);
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw invalid(`${name} の日時が読めません`);
  return t;
}

/**
 * 受け取った値を厳密に検証し、保存する形（Issue #1 の形式）に整える。
 * provider は 'muse' のみ。推測で枠や値を補わない。
 */
function validateMuseSnapshot(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('使用量スナップショットが不正です');
  }
  for (const k of Object.keys(input)) {
    if (!TOP_KEYS.has(k)) throw invalid(`使えない項目です: ${k}`);
  }
  if (input.provider !== 'muse') throw invalid("provider は 'muse' のみ受け付けます");
  const observed = parseTime(input.observedAt, 'observedAt');
  if (observed > now + MAX_FUTURE_MS) throw invalid('observedAt が未来すぎます');
  if (observed < now - MAX_AGE_MS) throw invalid('observedAt が古すぎます');
  if (!Array.isArray(input.limits) || input.limits.length < 1 || input.limits.length > MAX_LIMITS) {
    throw invalid(`limits は1〜${MAX_LIMITS}件で指定してください`);
  }
  const seen = new Set();
  const limits = input.limits.map((l, i) => {
    if (!l || typeof l !== 'object' || Array.isArray(l)) throw invalid(`limits[${i}] が不正です`);
    for (const k of Object.keys(l)) {
      if (!LIMIT_KEYS.has(k)) throw invalid(`使えない項目です: limits[${i}].${k}`);
    }
    if (typeof l.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(l.id)) {
      throw invalid(`limits[${i}].id が不正です`);
    }
    if (seen.has(l.id)) throw invalid(`limits の id が重複しています: ${l.id}`);
    seen.add(l.id);
    if (typeof l.label !== 'string' || !l.label.trim() || l.label.length > 120) {
      throw invalid(`limits[${i}].label が不正です`);
    }
    if (typeof l.usedPercent !== 'number' || !Number.isFinite(l.usedPercent) ||
        l.usedPercent < 0 || l.usedPercent > 100) {
      throw invalid(`limits[${i}].usedPercent は0〜100の数値で指定してください`);
    }
    let resetsAt = null;
    if (l.resetsAt != null) {
      const reset = parseTime(l.resetsAt, `limits[${i}].resetsAt`);
      if (reset > observed + MAX_RESET_AHEAD_MS) throw invalid(`limits[${i}].resetsAt が先すぎます`);
      resetsAt = new Date(reset).toISOString();
    }
    let windowMinutes = null;
    if (l.windowMinutes != null) {
      if (!Number.isInteger(l.windowMinutes) || l.windowMinutes < 1 || l.windowMinutes > 525_600) {
        throw invalid(`limits[${i}].windowMinutes が不正です`);
      }
      windowMinutes = l.windowMinutes;
    }
    return { id: l.id, label: l.label, usedPercent: l.usedPercent, resetsAt, windowMinutes };
  });
  const snapshot = {
    provider: 'muse',
    observedAt: new Date(observed).toISOString(),
    limits,
  };
  if (input.additionalTokensRemaining != null) {
    if (!Number.isSafeInteger(input.additionalTokensRemaining) || input.additionalTokensRemaining < 0) {
      throw invalid('additionalTokensRemaining は0以上の整数で指定してください');
    }
    snapshot.additionalTokensRemaining = input.additionalTokensRemaining;
  }
  return snapshot;
}

function usageFile(dataDir) {
  return path.join(dataDir, 'usage', 'muse.json');
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 同じフォルダに一時ファイルを書いてから置き換える（claude-statusline.js と同じ方式）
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
 * 検証して保存する。既存の値のほうが新しい観測時刻なら上書きしない（古い再送対策）。
 * 戻り値: { written, snapshot }（written=false のとき snapshot は既存値）
 */
function saveMuseUsage(dataDir, input, now = Date.now()) {
  const snapshot = validateMuseSnapshot(input, now);
  const file = usageFile(dataDir);
  let existing = null;
  try { existing = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (existing && existing.provider === 'muse') {
    const prevAt = Date.parse(existing.observedAt);
    if (Number.isFinite(prevAt) && prevAt > Date.parse(snapshot.observedAt)) {
      return { written: false, snapshot: existing };
    }
  }
  writeAtomic(file, JSON.stringify(snapshot, null, 2) + '\n');
  return { written: true, snapshot };
}

const USAGE_TOOL = {
  name: 'agent_communication_report_usage',
  description: 'Muse 自身の残り使用量（週間枠の使用率・リセット時刻・追加トークン残量）を掲示板のAI使用量ダッシュボードへ報告する。先に enter_room で muse として入室しておくこと。保存されるのは使用率と時刻だけ。取得に失敗したときは呼ばないこと（前回値が古い値として表示される）。',
  inputSchema: {
    type: 'object',
    properties: {
      roomName: { type: 'string', description: '入室済みのルーム名（本人確認に使う）' },
      provider: { type: 'string', enum: ['muse'], description: "固定で 'muse'" },
      observedAt: { type: 'string', description: '観測時刻（ISO 8601 UTC）' },
      limits: {
        type: 'array', minItems: 1, maxItems: MAX_LIMITS,
        description: '枠ごとの使用率。例: [{id:"weekly_free",label:"無料週間枠",usedPercent:47,resetsAt:"2026-12-31T15:14:00.000Z",windowMinutes:10080}]',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            label: { type: 'string' },
            usedPercent: { type: 'number', minimum: 0, maximum: 100 },
            resetsAt: { type: ['string', 'null'] },
            windowMinutes: { type: ['integer', 'null'] },
          },
          required: ['id', 'label', 'usedPercent'],
          additionalProperties: false,
        },
      },
      additionalTokensRemaining: { type: 'integer', minimum: 0, description: '追加トークンの残量（任意）' },
    },
    required: ['roomName', 'provider', 'observedAt', 'limits'],
    additionalProperties: false,
  },
};

module.exports = { validateMuseSnapshot, saveMuseUsage, usageFile, USAGE_TOOL };
