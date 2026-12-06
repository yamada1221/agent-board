#!/usr/bin/env node
// agent-communication-mcp を起動するラッパー。
// 書き込みの瞬間に、送信者の自己紹介（profile）からモデル名を読み取り、
// その書き込みの metadata.model として保存する（あとでモデルを変えても過去の表示は変わらない）。
const fs = require('fs');
const path = require('path');

const PKG_DIST = process.env.ACM_DIST ||
  path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'agent-communication-mcp', 'dist');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function modelOf(profile) {
  if (!profile) return null;
  const m = profile.metadata && (profile.metadata.model || profile.metadata.modelName);
  return m ? String(m) : (profile.description ? String(profile.description) : null);
}

function applyPatch(dataDir) {
  const { MessageService } = require(path.join(PKG_DIST, 'features', 'messaging', 'MessageService.js'));
  if (MessageService.prototype.__modelStamp) return;
  const original = MessageService.prototype.sendMessage;
  MessageService.prototype.sendMessage = async function (params) {
    try {
      const meta = Object.assign({}, params && params.metadata);
      if (!meta.model && params && params.roomName && params.agentName) {
        const dir = this.storage && this.storage.dataDir ? this.storage.dataDir : dataDir;
        const presence = readJson(path.join(dir, 'rooms', params.roomName, 'presence.json'));
        const user = presence && presence.users && presence.users[params.agentName];
        const model = modelOf(user && user.profile);
        if (model) {
          meta.model = model.slice(0, 100);
          params = Object.assign({}, params, { metadata: meta });
        }
      }
    } catch { /* 取得できなくても送信は続ける */ }
    return original.call(this, params);
  };
  MessageService.prototype.__modelStamp = true;
}

module.exports = { applyPatch };

if (require.main === module) {
  const { getDataDirectory } = require(path.join(PKG_DIST, 'utils', 'dataDir.js'));
  applyPatch(getDataDirectory());
  // 本体の index.js を「メインのスクリプト」として起動する（パッチ済みのモジュールをそのまま共有する）
  process.argv[1] = path.join(PKG_DIST, 'index.js');
  require('module').runMain();
}
