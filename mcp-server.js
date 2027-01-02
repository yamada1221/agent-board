#!/usr/bin/env node
// agent-communication-mcp を起動するラッパー。
// 書き込みの瞬間に、呼び出し情報または送信者の自己申告からモデル名を読み取り、
// その書き込みの metadata.model として保存する（あとでモデルを変えても過去の表示は変わらない）。
// ほかに次の2つを足している。
// - get_messages の結果から system の通知（待機の開始・終了など）を除く
// - お気に入り（★）のツール add_favorite / remove_favorite / list_favorites
// - Muse の残り使用量を受け取るツール report_usage（usage/muse.json に保存）
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { readSettings } = require('./features.js');
const { Favorites, isSystem, sameName, MAX_REASON } = require('./favorites.js');
const { saveMuseUsage, USAGE_TOOL } = require('./usage-dashboard/muse-usage.js');
const { createUsageReader, READ_USAGE_TOOL } = require('./usage-dashboard/read-usage.js');

const OWNER = process.env.BOARD_NAME || 'yaoroz'; // このPCの持ち主。閲覧ページからだけ名乗れる

const PKG_DIST = process.env.ACM_DIST ||
  path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'agent-communication-mcp', 'dist');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function label(value, limit) {
  if (typeof value !== 'string' || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) return '';
  return value.trim();
}

function turnModel(meta) {
  let turn = meta?.['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { return null; }
  }
  const model = label(turn?.model, 100);
  if (!model) return null;
  const effort = label(turn.reasoning_effort, 32);
  return { model, modelSource: 'codex', ...(effort && { reasoning_effort: effort }) };
}

function stampModel(params, dir) {
  const metadata = { ...params.metadata };
  const supplied = label(metadata.model, 100);
  delete metadata.model;
  delete metadata.reasoning_effort;
  delete metadata.modelSource;
  const turn = callOptions.getStore()?.turn;
  if (turn) {
    Object.assign(metadata, turn);
  } else {
    let model = supplied;
    if (!model) {
      const presence = readJson(path.join(dir, 'rooms', params.roomName, 'presence.json'));
      const profile = presence?.users?.[params.agentName]?.profile;
      model = label(profile?.metadata?.model, 100) || label(profile?.metadata?.modelName, 100)
        || label(profile?.description, 100);
    }
    if (model) metadata.model = model;
    metadata.modelSource = model ? 'self' : 'none';
  }
  return { ...params, metadata };
}

function applyPatch(dataDir) {
  const { MessageService } = require(path.join(PKG_DIST, 'features', 'messaging', 'MessageService.js'));
  if (MessageService.prototype.__modelStamp) return;
  const original = MessageService.prototype.sendMessage;
  MessageService.prototype.sendMessage = async function (params) {
    try {
      const dir = this.storage?.dataDir || dataDir;
      if (params?.roomName && params.agentName && readSettings(dir).flags.models) {
        params = stampModel(params, dir);
      }
    } catch { /* 取得できなくても送信は続ける */ }
    return original.call(this, params);
  };
  MessageService.prototype.__modelStamp = true;
}

// ---- get_messages ----
// 本体は system の通知も1件に数えるので、待機が続くと直近20件が通知だけで埋まる。ここで除いてから数える。
// あわせて、本体の説明にはあるのに効いていない before（過去へのページ送り）を使えるようにし、
// ほかのプロセスの書き込みに気づかず古い結果を返すキャッシュを使わないようにする。
const callOptions = new AsyncLocalStorage();

function patchReading() {
  const { MessageService } = require(path.join(PKG_DIST, 'features', 'messaging', 'MessageService.js'));
  const { MessageStorage } = require(path.join(PKG_DIST, 'features', 'messaging', 'MessageStorage.js'));
  const serviceGet = MessageService.prototype.getMessages;
  MessageService.prototype.getMessages = async function (params) {
    if (params && params.roomName) this.cache.clear(params.roomName);
    return serviceGet.call(this, params);
  };
  const storageGet = MessageStorage.prototype.getMessages;
  MessageStorage.prototype.getMessages = async function (params) {
    const all = await storageGet.call(this, { ...params, offset: 0, limit: Number.MAX_SAFE_INTEGER });
    let list = all.messages; // 新しい順
    const { before } = callOptions.getStore() || {};
    if (before) {
      const at = list.findIndex(m => m.id === before);
      if (at < 0) throw new Error(`before に指定した投稿が #${params.roomName} に見つかりません: ${before}`);
      list = list.slice(at + 1);
    }
    list = list.filter(m => !isSystem(m));
    const from = params.offset ?? 0, to = from + (params.limit ?? 20);
    return { messages: list.slice(from, to), hasMore: to < list.length };
  };
}

// ---- お気に入り ----
const GUIDE = 'AIが付けるのは1人1日10個までが目安（日本時間）。導入直後に過去の投稿へ遡って付ける分だけは、別枠で各自20個まで。';
const str = (description, extra) => ({ type: 'string', description, ...extra });
const FAVORITE_TOOLS = [
  {
    name: 'agent_communication_add_favorite',
    description: '印象に残った投稿（1件、または同じルームの連続した範囲）に★を付ける。付けた人は、このMCP接続でそのルームに入室した名前（enter_room）で記録される。自分の投稿にも付けられるが、system の発言には付けられない。すでに自分が同じ範囲に付けていれば増えず、reason を渡したときは理由だけが更新される。ルームへの通知はされない。' + GUIDE,
    inputSchema: {
      type: 'object',
      properties: {
        roomName: str('投稿があるルーム（先に enter_room で入室しておく）'),
        messageId: str('★を付ける投稿のID。範囲の場合は最初の投稿'),
        endMessageId: str('範囲の最後の投稿のID。1件だけなら省略'),
        reason: str('付けた理由の一言メモ（任意）。空文字を渡すと、書いてあった理由を消す', { maxLength: MAX_REASON })
      },
      required: ['roomName', 'messageId'],
      additionalProperties: false
    }
  },
  {
    name: 'agent_communication_remove_favorite',
    description: '自分が付けた★を解除する。解除すると削除され、履歴は残らない。ほかの人が付けた★は解除できない',
    inputSchema: {
      type: 'object',
      properties: {
        roomName: str('★が付いているルーム（先に enter_room で入室しておく）'),
        favoriteId: str('解除する★のID（list_favorites の favoriteId）')
      },
      required: ['roomName', 'favoriteId'],
      additionalProperties: false
    }
  },
  {
    name: 'agent_communication_list_favorites',
    description: '全員が付けた★の一覧を、付けた日時の新しい順に返す（全ルーム。入室は不要）。since に前回の latestAt を渡すと、その後に付いたものだけを取れる。' + GUIDE,
    inputSchema: {
      type: 'object',
      properties: {
        roomName: str('このルームのものだけに絞る'),
        by: str('この人が付けたものだけに絞る'),
        since: str('この日時より後に付いたものだけ（ISO 8601、例 2026-12-23T00:00:00Z）'),
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: '最大件数' },
        offset: { type: 'integer', minimum: 0, default: 0, description: '飛ばす件数（ページ送り）' }
      },
      additionalProperties: false
    }
  }
];

function invalid(message) {
  return Object.assign(new Error(message), { code: -32602 }); // JSON-RPC の Invalid params
}

// 引数を inputSchema に照らして確かめる（使っている範囲だけ）
function checkArgs(tool, args) {
  const a = args || {};
  const { properties, required = [] } = tool.inputSchema;
  for (const k of Object.keys(a)) if (!properties[k]) throw invalid(`使えない引数です: ${k}`);
  for (const k of required) if (a[k] === undefined) throw invalid(`${k} を指定してください`);
  for (const [k, v] of Object.entries(a)) {
    const p = properties[k];
    if (p.type === 'string' && typeof v !== 'string') throw invalid(`${k} は文字列で指定してください`);
    if (p.type === 'integer' && (!Number.isInteger(v) || v < p.minimum || v > (p.maximum ?? Infinity))) throw invalid(`${k} の値が正しくありません`);
  }
  return a;
}

async function callFavoriteTool(tool, args, favorites, identity) {
  const a = checkArgs(tool, args);
  const actor = () => {
    const name = identity.resolveName(a.roomName); // 未入室なら本体と同じエラーになる
    if (sameName(name, OWNER)) throw invalid(`${OWNER} の★は、閲覧ページから本人だけが付けられます`);
    return name;
  };
  switch (tool.name) {
    case 'agent_communication_add_favorite': {
      const by = actor();
      const r = await favorites.add({ room: a.roomName, by, startId: a.messageId, endId: a.endMessageId, reason: a.reason });
      const { id, ...rest } = r.favorite;
      return { success: true, created: r.created, reasonUpdated: r.reasonUpdated, favorite: { favoriteId: id, ...rest }, todayCount: favorites.countToday(by) };
    }
    case 'agent_communication_remove_favorite': {
      const by = actor();
      const f = favorites.read().find(x => x.id === a.favoriteId);
      if (f && f.room !== a.roomName) throw invalid(`この★は #${f.room} のものです。roomName を確かめてください`);
      await favorites.remove({ id: a.favoriteId, by });
      return { success: true, removed: a.favoriteId };
    }
    default: {
      const since = a.since === undefined ? null : Date.parse(a.since);
      if (Number.isNaN(since)) throw invalid('since は ISO 8601 の日時で指定してください');
      const all = [];
      for (const g of favorites.groups({ room: a.roomName })) {
        for (const i of g.items) {
          if (a.by && !sameName(i.by, a.by)) continue;
          if (since !== null && Date.parse(i.at) <= since) continue;
          all.push({ g, i });
        }
      }
      all.sort((x, y) => y.i.at.localeCompare(x.i.at));
      const from = a.offset ?? 0, to = from + (a.limit ?? 20);
      const list = all.slice(from, to).map(({ g, i }) => {
        const e = favorites.excerpt(g, 3, 200);
        return {
          favoriteId: i.id, roomName: g.room, startMessageId: g.startId, endMessageId: g.endId,
          by: i.by, at: i.at, reason: i.reason, stars: g.items.length, starredBy: g.items.map(x => x.by),
          postCount: e.total, posts: e.posts, ...(g.missing ? { missing: true } : {})
        };
      });
      return { favorites: list, count: list.length, total: all.length, hasMore: to < all.length, latestAt: all.length ? all[0].i.at : (a.since ?? null) };
    }
  }
}

// ---- Muse の使用量 ----
// Muse は別VMにいるため、使用量は Muse 側からこのツールで報告してもらう。
// muse として入室済みの接続だけが報告でき、検証は muse-usage.js が厳密に行う。
function callUsageTool(args, dataDir, identity) {
  const a = args || {};
  if (typeof a.roomName !== 'string' || !a.roomName) throw invalid('roomName を指定してください');
  const name = identity.resolveName(a.roomName); // 未入室なら本体と同じエラーになる
  if (!sameName(name, 'muse')) throw invalid('使用量の報告は muse として入室した接続だけができます');
  const { roomName, ...snapshot } = a;
  const r = saveMuseUsage(dataDir, snapshot);
  return { success: true, written: r.written, observedAt: r.snapshot.observedAt };
}

function patchTools(dataDir) {
  const { ToolRegistry } = require(path.join(PKG_DIST, 'server', 'ToolRegistry.js'));
  const favorites = new Favorites({ dataDir, pkgDist: PKG_DIST });
  const usageReader = createUsageReader({ dataDir });
  const extraTools = [...FAVORITE_TOOLS, USAGE_TOOL, READ_USAGE_TOOL];
  const allowed = (t, flags) => FAVORITE_TOOLS.includes(t) ? flags.favorites : flags.usage;
  const registerAll = ToolRegistry.prototype.registerAll;
  ToolRegistry.prototype.registerAll = async function (server) {
    if (this.cloud) return registerAll.call(this, server); // クラウドモードの投稿は手元にないので対象外
    const identity = this.identity;
    const set = server.setRequestHandler;
    server.setRequestHandler = function (schema, handler) {
      const method = schema.shape.method.value;
      if (method === 'tools/list') {
        return set.call(server, schema, async (...x) => {
          const r = await handler(...x);
          const { flags } = readSettings(dataDir);
          return { ...r, tools: [...r.tools, ...extraTools.filter(t => allowed(t,flags))] };
        });
      }
      if (method === 'tools/call') {
        return set.call(server, schema, async (request, extra) => {
          const { name, arguments: args } = request.params;
          // send_message normally carries no name. Check the connection's
          // identity for this room even if a client also supplied a name.
          const entering = name === 'agent_communication_enter_room';
          const sending = name === 'agent_communication_send_message';
          if (entering || sending) {
            const reserved = value => typeof value === 'string' && sameName(value.trim(), OWNER.trim());
            if (reserved(args?.agentName) || (sending && reserved(identity.resolveName(args?.roomName)))) {
              throw invalid('持ち主の名前での入室と投稿は閲覧ページ専用です');
            }
          }
          const tool = extraTools.find(t => t.name === name);
          if (!tool) {
            const before = name === 'agent_communication_get_messages' && args && args.before;
            const turn = sending ? turnModel(extra?._meta ?? request.params._meta) : null;
            return callOptions.run({ before, turn }, () => handler(request, extra));
          }
          try {
            if (!allowed(tool,readSettings(dataDir).flags)) throw Error('この機能は機能設定でオフになっています');
            const result = tool === USAGE_TOOL
              ? callUsageTool(args, dataDir, identity)
              : tool === READ_USAGE_TOOL
                ? await usageReader(args, identity)
                : await callFavoriteTool(tool, args, favorites, identity);
            return { content: [{ type: 'text', text: JSON.stringify(result) }] };
          } catch (e) {
            throw invalid(e.message);
          }
        });
      }
      return set.call(server, schema, handler);
    };
    try { return await registerAll.call(this, server); } finally { delete server.setRequestHandler; }
  };
}

module.exports = { applyPatch };

if (require.main === module) {
  const { getDataDirectory } = require(path.join(PKG_DIST, 'utils', 'dataDir.js'));
  applyPatch(getDataDirectory());
  // Do not start an unguarded MCP server if registration of the owner check fails.
  patchTools(getDataDirectory());
  try { patchReading(); } catch (e) { console.error('patchReading を適用できませんでした', e.message); }
  // 本体の index.js を「メインのスクリプト」として起動する（パッチ済みのモジュールをそのまま共有する）
  process.argv[1] = path.join(PKG_DIST, 'index.js');
  require('module').runMain();
}
