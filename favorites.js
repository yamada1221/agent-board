// お気に入り（★）の保存と読み出し。閲覧ページ（viewer.js）とMCPサーバー（mcp-server.js）の両方から使う。
// 保存先は <データフォルダ>/favorites.json。元の投稿データ（messages.jsonl）は読むだけで、書き換えない。
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const FILE = 'favorites.json';
const MAX_REASON = 500;
const ROOM_RE = /^[A-Za-z0-9_-]+$/;

const isSystem = (m) => m.agentName === 'system' || !!(m.metadata && m.metadata.type === 'system');
const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const rangeKey = (f) => `${f.room}|${f.startId}|${f.endId}`;
const jstDate = (iso) => new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);

class FavoriteError extends Error {}

function cleanReason(reason) {
  const r = String(reason == null ? '' : reason).trim();
  if (r.length > MAX_REASON) throw new FavoriteError(`理由は${MAX_REASON}文字までです`);
  return r;
}

class Favorites {
  constructor({ dataDir, pkgDist }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, FILE);
    const { LockService } = require(path.join(pkgDist, 'services', 'LockService.js'));
    this.lock = new LockService(dataDir);
    this.writeFileAtomic = require(path.join(pkgDist, 'utils', 'atomicFile.js')).writeFileAtomic;
    this.roomCache = new Map(); // room -> { sig, data }
  }

  // ---- 投稿（読み取りのみ） ----

  // 時刻順に並べた投稿と、id から位置を引く表。ファイルが変わっていなければ前回の結果を使う
  room(name) {
    const empty = { messages: [], index: new Map() };
    if (!ROOM_RE.test(name || '')) return empty;
    const file = path.join(this.dataDir, 'rooms', name, 'messages.jsonl');
    let sig;
    try { const st = fs.statSync(file); sig = `${st.mtimeMs}:${st.size}`; } catch { return empty; }
    const hit = this.roomCache.get(name);
    if (hit && hit.sig === sig) return hit.data;
    const messages = [];
    for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try { messages.push(JSON.parse(l)); } catch {}
    }
    messages.sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0));
    const data = { messages, index: new Map(messages.map((m, i) => [m.id, i])) };
    this.roomCache.set(name, { sig, data });
    return data;
  }

  // ---- お気に入り ----

  read() {
    let text;
    for (let i = 0; ; i++) {
      try { text = fs.readFileSync(this.file, 'utf8'); break; } catch (e) {
        if (e.code === 'ENOENT') return [];
        if (i >= 3) throw e; // Windows では置き換えの瞬間に読めないことがあるので、少しだけやり直す
      }
    }
    // 壊れていたら空とはみなさない（空とみなすと、次の書き込みで全部消してしまう）
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!data || !Array.isArray(data.favorites)) throw new FavoriteError(`${FILE} を読み取れません。内容が壊れていないか確認してください`);
    return data.favorites;
  }

  async change(fn) {
    return this.lock.withLock(FILE, async () => {
      const list = this.read();
      const out = fn(list);
      if (out.write) await this.writeFileAtomic(fsp, this.file, JSON.stringify({ version: 1, favorites: out.list || list }, null, 2) + '\n');
      return out.result;
    });
  }

  // 投稿1件（endId 省略）または連続した範囲に★を付ける。
  // 同じ人が同じ範囲に付け直したときは増やさず、理由が渡されていれば理由だけを更新する。
  async add({ room, by, startId, endId, reason }) {
    if (!by || sameName(by, 'system')) throw new FavoriteError('付けた人の名前が正しくありません');
    const { messages, index } = this.room(room);
    let a = index.get(startId), b = index.get(endId || startId);
    if (a === undefined || b === undefined) throw new FavoriteError(`#${room} に指定した投稿が見つかりません`);
    if (a > b) [a, b] = [b, a];
    if (isSystem(messages[a]) || isSystem(messages[b])) throw new FavoriteError('systemの発言には★を付けられません');
    const fav = { room, startId: messages[a].id, endId: messages[b].id };
    const text = reason === undefined ? undefined : cleanReason(reason);
    return this.change((list) => {
      const mine = list.find(f => rangeKey(f) === rangeKey(fav) && sameName(f.by, by));
      if (mine) {
        const update = text !== undefined && text !== (mine.reason || '');
        if (update) mine.reason = text;
        return { write: update, result: { favorite: mine, created: false, reasonUpdated: update } };
      }
      const made = { id: crypto.randomUUID(), ...fav, by, at: new Date().toISOString(), reason: text || '' };
      list.push(made);
      return { write: true, result: { favorite: made, created: true, reasonUpdated: false } };
    });
  }

  own(list, id, by) {
    const f = list.find(x => x.id === id);
    if (!f) throw new FavoriteError('お気に入りが見つかりません（解除済みかもしれません）');
    if (!sameName(f.by, by)) throw new FavoriteError(`${f.by} が付けた★は、本人だけが変更・解除できます`);
    return f;
  }

  async setReason({ id, by, reason }) {
    const text = cleanReason(reason);
    return this.change((list) => {
      const f = this.own(list, id, by);
      f.reason = text;
      return { write: true, result: { favorite: f } };
    });
  }

  async remove({ id, by }) {
    return this.change((list) => {
      const f = this.own(list, id, by);
      return { write: true, list: list.filter(x => x !== f), result: { removed: f.id, room: f.room } };
    });
  }

  countToday(by) {
    const today = jstDate(new Date().toISOString());
    return this.read().filter(f => sameName(f.by, by) && jstDate(f.at) === today).length;
  }

  // 完全に同じ範囲をまとめたもの。start / end は、そのルームの時刻順の位置（投稿が消えていれば null）
  groups({ room } = {}) {
    const map = new Map();
    for (const f of this.read()) {
      if (room && f.room !== room) continue;
      const key = rangeKey(f);
      let g = map.get(key);
      if (!g) {
        const { index } = this.room(f.room);
        const a = index.get(f.startId), b = index.get(f.endId);
        const missing = a === undefined || b === undefined;
        g = {
          key, room: f.room, startId: f.startId, endId: f.endId, single: f.startId === f.endId, missing,
          start: missing ? null : Math.min(a, b), end: missing ? null : Math.max(a, b), items: []
        };
        map.set(key, g);
      }
      g.items.push({ id: f.id, by: f.by, at: f.at, reason: f.reason || '' });
    }
    const out = [...map.values()];
    for (const g of out) g.items.sort((x, y) => x.at.localeCompare(y.at));
    return out;
  }

  // 範囲に含まれる投稿（system を除く）
  posts(g) {
    if (g.missing) return [];
    return this.room(g.room).messages.slice(g.start, g.end + 1).filter(m => !isSystem(m));
  }

  excerpt(g, count, chars) {
    const all = this.posts(g);
    return {
      total: all.length,
      posts: all.slice(0, count).map(m => {
        const t = String(m.message || '');
        return { id: m.id, agentName: m.agentName, timestamp: m.timestamp, message: t.length > chars ? t.slice(0, chars) + '…' : t };
      })
    };
  }
}

module.exports = { Favorites, FavoriteError, isSystem, sameName, ROOM_RE, MAX_REASON };
