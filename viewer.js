// AI掲示板ビューア（Agent Communication MCP のファイルモード用・PC内のみ）
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');

const PORT = Number(process.env.BOARD_PORT || 8787);
const ME = process.env.BOARD_NAME || 'yaoroz';
const DATA_DIR = process.env.AGENT_COMM_DATA_DIR || path.join(os.homedir(), '.agent-communication-mcp');
const PKG_DIST = process.env.ACM_DIST ||
  path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'agent-communication-mcp', 'dist');

const { createSettings } = require('./features.js');
const settings = createSettings(DATA_DIR, __dirname, process.env);
const enabled = key => settings.current.flags[key];

const { RoomsAPI } = require(path.join(PKG_DIST, 'features', 'rooms', 'index.js'));
const { MessagingAPI } = require(path.join(PKG_DIST, 'features', 'messaging', 'index.js'));
const { createRoomImages, validRoom } = require('./media/room-images');
const { imagePost, sendImages } = require('./media/image-post');
const images = createRoomImages({ dataDir: DATA_DIR, boardDir: __dirname });
const { Favorites, FavoriteError, isSystem, sameName, ROOM_RE } = require('./favorites.js');
const { createHistory, SAMPLE_MS } = require('./usage-dashboard/history.js');
const { createDashboard, CLAUDE_OFFER } = require('./usage-dashboard/dashboard.js');
const { createClaudeRefresh } = require('./usage-dashboard/claude-usage.js');
const usage = createDashboard({ dataDir: DATA_DIR, refreshClaude: createClaudeRefresh({ dataDir: DATA_DIR }) });
const tiboMonitor = require('./usage-dashboard/tibo').createTiboMonitor();
const resetMonitor = require('./usage-dashboard/openai-resets').createResetMonitor();
const saveHistory = createHistory(DATA_DIR);
async function sampleUsage(includeHistory = false) {
  tiboMonitor.refresh();
  resetMonitor.refresh(); // 外部の応答を待たずに通常の使用量を返す
  const snapshot = await usage.get();
  if (includeHistory) snapshot.openaiReset = resetMonitor.current() ?? tiboMonitor.current();
  if (!enabled('history')) return includeHistory ? {...snapshot, claudeOffer:CLAUDE_OFFER} : snapshot;
  try {
    const history = await saveHistory(snapshot, includeHistory);
    if (includeHistory) return { ...snapshot, history, claudeOffer: CLAUDE_OFFER };
  } catch {
    // Recording problems must not break current quotas or the MCP reader.
    if (includeHistory) return { ...snapshot, historyError: true, claudeOffer: CLAUDE_OFFER };
  }
  return snapshot;
}
const favorites = new Favorites({ dataDir: DATA_DIR, pkgDist: PKG_DIST });
const rooms = new RoomsAPI(DATA_DIR);
const messaging = new MessagingAPI(DATA_DIR);
const { createSummon } = require(path.join(__dirname,'summon','service.js'));
let summon;
let usageTimer, feed, calendar;
function updateServices() {
  if (!enabled('calendar')) {
    calendar?.stop();
    calendar = null;
  } else if (!calendar) {
    try {
      calendar = require('./calendar/index.js').startCalendar({
        dataDir:DATA_DIR, rooms, messaging, readRoom:room => favorites.room(room)
      });
    } catch {
      console.error('カレンダー転記を開始できませんでした。設定と依存パッケージを確認してください。');
    }
  }
  if (enabled('history') && !settings.current.noPoll) {
    if (!usageTimer) {
      const poll = () => sampleUsage().catch(() => {});
      poll();
      usageTimer = setInterval(poll, SAMPLE_MS);
      usageTimer.unref();
    }
  } else if (usageTimer) {
    clearInterval(usageTimer);
    usageTimer = null;
  }
  if (feed) feed.setEnabled(enabled('bluesky'));
  else if (enabled('bluesky')) {
    try {
      feed = require('./bluesky.js').startBluesky({
        boardDir:__dirname, rooms, messaging, imagesEnabled: () => enabled('images')
      });
    } catch (e) {
      console.error('Bluesky転記を開始できませんでした', e.message);
    }
  }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function listRooms() {
  const data = readJson(path.join(DATA_DIR, 'rooms.json'), { rooms: {} });
  return Object.entries(data.rooms || {}).map(([name, r]) => {
    const presence = readJson(path.join(DATA_DIR, 'rooms', name, 'presence.json'), { users: {} });
    // オンラインの人だけ。大文字・小文字違いの同じ名前（Claude と claude など）は1つにまとめる
    const seenNames = new Set();
    const users = Object.entries(presence.users || {})
      .filter(([, u]) => !u || u.status !== 'offline')
      .map(([n]) => n)
      .sort((a, b) => (a === a.toLowerCase() ? 0 : 1) - (b === b.toLowerCase() ? 0 : 1))
      .filter(n => { const k = n.toLowerCase(); if (seenNames.has(k)) return false; seenNames.add(k); return true; })
      .sort((a, b) => a.localeCompare(b));
    let count = 0, last = '';
    try {
      const lines = fs.readFileSync(path.join(DATA_DIR, 'rooms', name, 'messages.jsonl'), 'utf8').split('\n').filter(Boolean);
      // 件数に system の発言（入退室・待機の通知など）は数えない
      for (const l of lines) {
        try {
          const m = JSON.parse(l);
          const t = m.timestamp || '';
          if (t > last) last = t;
          if (!isSystem(m)) count++;
        } catch {}
      }
    } catch {}
    return { name, description: r.description || '', users, count, last };
  }).sort((a, b) => (b.last || '').localeCompare(a.last || ''));
}

// 表示する投稿。件数は system の発言を除いて数える（間にある system の発言も一緒に返す）。
// - 通常：直近の limit 件
// - around：その投稿（aroundEnd まで）の前 before 件・後 after 件
// - favOnly：★が付いた投稿だけ（by を指定すると、その人が付けたものだけ）
function readMessages(room, { limit = 300, around, aroundEnd, before = 30, after = 30, favOnly, by } = {}) {
  const { messages, index } = favorites.room(room);
  // お気に入りのファイルが読めないときも、会話そのものは表示する
  let groups = [], favError;
  if (enabled('favorites')) try { groups = favorites.groups({ room }).filter(g => !g.missing); } catch (e) { favError = e.message; }
  if (favOnly) {
    if (by) groups = groups.filter(g => g.items.some(i => sameName(i.by, by)));
    const picked = new Set();
    for (const g of groups) for (let i = g.start; i <= g.end; i++) if (!isSystem(messages[i])) picked.add(i);
    const order = [...picked].sort((x, y) => x - y);
    return { groups, messages: order.map(i => ({ ...messages[i], pos: i })), hasOlder: false, hasNewer: false, favError };
  }
  const walk = (i, step, n) => { // i から step 方向へ、system 以外を n 件含むところまで進む
    while (n > 0 && i + step >= 0 && i + step < messages.length) { i += step; if (!isSystem(messages[i])) n--; }
    return i;
  };
  let from, to; // to は含まない
  const at = around ? index.get(around) : undefined;
  if (at !== undefined) {
    from = walk(at, -1, before);
    to = walk(Math.max(at, index.get(aroundEnd) ?? at), 1, after) + 1;
  } else {
    from = walk(messages.length, -1, limit);
    to = messages.length;
  }
  return {
    groups: groups.filter(g => g.end >= from && g.start < to),
    messages: messages.slice(from, to).map((m, i) => ({ ...m, pos: from + i })),
    hasOlder: messages.slice(0, from).some(m => !isSystem(m)),
    hasNewer: messages.slice(to).some(m => !isSystem(m)),
    notFound: !!around && at === undefined,
    favError
  };
}

// 全ルームの★の一覧（同じ範囲は1つにまとめる）
function listFavorites() {
  return favorites.groups().map(g => {
    const excerpt = favorites.excerpt(g, 3, 400);
    const {messages, index} = favorites.room(g.room);
    const posts = excerpt.posts.map(p => {
      const original = messages[index.get(p.id)];
      if (!original) return p;
      const {displayText, previews} = images.present(g.room, original, enabled('images'));
      return {...p, displayText: displayText.length > 400 ? displayText.slice(0,400)+'…' : displayText, previews};
    });
    return {...g, ...excerpt, posts};
  });
}

// 各エージェントの自己紹介（モデル名など）。そのルームのものを優先し、なければ他ルームのものを使う
function profiles(room) {
  const out = {};
  const label = (p) => {
    if (!p) return '';
    const m = p.metadata && (p.metadata.model || p.metadata.modelName);
    return String(m || p.description || p.role || '').slice(0, 80);
  };
  const data = readJson(path.join(DATA_DIR, 'rooms.json'), { rooms: {} });
  const names = [room, ...Object.keys(data.rooms || {}).filter(n => n !== room)];
  for (const n of names) {
    const pr = readJson(path.join(DATA_DIR, 'rooms', n, 'presence.json'), { users: {} });
    for (const [agent, u] of Object.entries(pr.users || {})) {
      const l = label(u.profile);
      if (l && !out[agent]) out[agent] = l;
    }
  }
  return out;
}

function body(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 100000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (e) { reject(e); } });
  });
}

function viewerRequest(req) {
  const host = req.headers.host || '';
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) &&
    (!req.headers.origin || req.headers.origin === 'http://' + host) &&
    (!req.headers['sec-fetch-site'] || ['none','same-origin'].includes(req.headers['sec-fetch-site']));
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return send(res, 400, { error: 'invalid URL' });
  }
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options':'DENY' });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'));
    }
    if (!viewerRequest(req)) return send(res, 403, { error:'forbidden' });
    if (url.pathname === '/api/features') {
      res.setHeader('Cache-Control','no-store');
      if (req.method === 'GET') return send(res,200,settings.current);
      if (req.method !== 'POST') return send(res,405,{error:'method not allowed'});
      const h = req.headers;
      if (h.origin !== 'http://' + h.host || h['x-board-settings'] !== '1' ||
          !/^application\/json(?:;|$)/i.test(h['content-type'] || '')) {
        return send(res,403,{error:'forbidden'});
      }
      let input;
      try { input = await body(req); } catch { return send(res,400,{error:'invalid JSON'}); }
      const result = settings.save(input);
      if (!result.state) return send(res,result.status,{error:result.error});
      updateServices();
      return send(res,200,result.state);
    }
    const disabled = () => send(res,403,{error:'この機能は機能設定でオフになっています'});
    if (req.method === 'GET' && (url.pathname.startsWith('/images/') || url.pathname.startsWith('/room-images/'))) {
      if (!enabled('images')) return disabled();
      const image = await images.read(url.pathname);
      if (!image) return send(res, 404, { error:'not found' });
      res.writeHead(200, { 'Content-Type':image.type, 'X-Content-Type-Options':'nosniff',
        'Cross-Origin-Resource-Policy':'same-origin', 'Cache-Control':'private, no-store' });
      return res.end(image.bytes);
    }
    if (req.method === 'GET' && url.pathname === '/api/usage') {
      res.setHeader('Cache-Control', 'no-store');
      if (!enabled('usage')) return disabled();
      return send(res, 200, await sampleUsage(url.searchParams.get('history') === '1'));
    }
    if (req.method === 'GET' && url.pathname === '/api/rooms') {
      // favNew：一覧を前回開いた後に付いた★の数
      const seen = url.searchParams.get('favSeen') || '';
      let favNew = 0;
      if (enabled('favorites')) try { favNew = favorites.read().filter(f => f.at > seen).length; } catch {}
      res.setHeader('Cache-Control','no-store');
      return send(res, 200, { me: ME, rooms: listRooms(), favNew, settings:settings.current,
        calendarFailed:enabled('calendar') && (!calendar || calendar.failed === true) });
    }
    if (req.method === 'GET' && url.pathname === '/api/messages') {
      const room = url.searchParams.get('room') || '';
      if (!/^[A-Za-z0-9_-]+$/.test(room)) return send(res, 400, { error: 'bad room' });
      const q = (k) => url.searchParams.get(k) || undefined;
      const num = (k) => Math.min(Math.max(parseInt(q(k), 10) || 30, 0), 5000);
      if (!enabled('favorites') && q('favOnly') === '1') return disabled();
      const view = readMessages(room, {
        around: q('around'), aroundEnd: q('aroundEnd'), before: num('before'), after: num('after'),
        favOnly: q('favOnly') === '1', by: q('by')
      });
      const messages = view.messages.map(m => images.present(room,m,enabled('images')));
      return send(res, 200, { room, ...view, messages, profiles: enabled('models') ? profiles(room) : {} });
    }
    if (url.pathname === '/api/summon') {
      res.setHeader('Cache-Control', 'no-store');
      if (!enabled('summon')) return disabled();
      summon ??= createSummon({ rooms, messaging, owner: ME, readRoom: room => favorites.room(room) });
      const result = await summon(req, url, body);
      return send(res, result.status, result.body);
    }
    if (url.pathname === '/api/favorites' && !enabled('favorites')) return disabled();
    if (req.method === 'GET' && url.pathname === '/api/favorites') {
      return send(res, 200, { me: ME, now: new Date().toISOString(), groups: listFavorites() });
    }
    if (req.method === 'POST' && url.pathname === '/api/favorites') {
      const b = await body(req);
      if (!enabled('favorites')) return disabled();
      // 閲覧ページからの操作は、つねにこのPCの持ち主の名義になる（名前は受け取らない）
      if (b.action === 'add') {
        if (!ROOM_RE.test(b.room || '')) return send(res, 400, { error: 'bad room' });
        return send(res, 200, await favorites.add({ room: b.room, by: ME, startId: b.startId, endId: b.endId, reason: b.reason }));
      }
      if (b.action === 'reason') return send(res, 200, await favorites.setReason({ id: b.id, by: ME, reason: b.reason }));
      if (b.action === 'remove') return send(res, 200, await favorites.remove({ id: b.id, by: ME }));
      return send(res, 400, { error: 'bad action' });
    }
    if (req.method === 'POST' && url.pathname === '/api/post') {
      const attached = /^multipart\/form-data\b/i.test(req.headers['content-type'] || '');
      if (attached && !enabled('images')) return disabled();
      if (attached && req.headers['x-board-images'] !== '1') {
        return send(res, 403, { error: 'forbidden' });
      }
      let post;
      try { post = attached ? await imagePost(req) : await body(req); }
      catch (e) { return send(res, 400, {error:attached ? e.message : 'invalid request'}); }
      const {room, message} = post;
      if (!validRoom(room) || typeof message !== 'string' || (!attached && !message.trim())) return send(res, 400, { error: 'empty' });
      if (!(await rooms.isUserInRoom(room, ME))) {
        await rooms.enterRoom(ME, room, { role: 'owner', description: 'このPCの持ち主（人間）' });
      }
      if (attached && !enabled('images')) return disabled();
      const publish = fields => messaging.sendMessage({ agentName: ME, roomName: room, ...fields });
      const r = attached ? await sendImages(post,images,publish) : await publish({message:message.trim()});
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/create') {
      const { room, description } = await body(req);
      if (!/^[A-Za-z0-9_-]{1,50}$/.test(room || '')) return send(res, 400, { error: 'ルーム名は英数字・-・_ のみ' });
      if (await rooms.roomExists(room)) return send(res, 409, { error: '同じ名前のルームがあります' });
      await rooms.createRoom(room, description || '');
      return send(res, 200, { success: true });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, e instanceof FavoriteError ? 400 : 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}/`;
  console.log(`AI掲示板: ${url}  (このウィンドウを閉じると止まります)`);
  updateServices();
  if (process.platform === 'win32' && !process.env.BOARD_NO_OPEN) exec(`start "" "${url}"`);
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`すでに起動しています: http://localhost:${PORT}/`);
    if (process.platform === 'win32' && !process.env.BOARD_NO_OPEN) exec(`start "" "http://localhost:${PORT}/"`);
    setTimeout(() => process.exit(0), 1500);
  } else { console.error(e); }
});
