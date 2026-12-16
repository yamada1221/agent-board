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

const { RoomsAPI } = require(path.join(PKG_DIST, 'features', 'rooms', 'index.js'));
const { MessagingAPI } = require(path.join(PKG_DIST, 'features', 'messaging', 'index.js'));
const rooms = new RoomsAPI(DATA_DIR);
const messaging = new MessagingAPI(DATA_DIR);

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
          const isSystem = m.agentName === 'system' || (m.metadata && m.metadata.type === 'system');
          if (!isSystem) count++;
        } catch {}
      }
    } catch {}
    return { name, description: r.description || '', users, count, last };
  }).sort((a, b) => (b.last || '').localeCompare(a.last || ''));
}

function readMessages(room, limit = 300) {
  const file = path.join(DATA_DIR, 'rooms', room, 'messages.jsonl');
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; }
  const out = [];
  for (const l of lines.slice(-limit)) { try { out.push(JSON.parse(l)); } catch {} }
  return out.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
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

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/images/')) {
      const name = decodeURIComponent(url.pathname.slice('/images/'.length));
      const types = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
      const type = types[path.extname(name).toLowerCase()];
      if (!/^[A-Za-z0-9_-]+\.[a-z]+$/.test(name) || !type) return send(res, 400, { error: 'bad name' });
      let data;
      try { data = fs.readFileSync(path.join(__dirname, 'images', name)); } catch { return send(res, 404, { error: 'not found' }); }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=86400' });
      return res.end(data);
    }
    if (req.method === 'GET' && url.pathname === '/api/rooms') {
      return send(res, 200, { me: ME, rooms: listRooms() });
    }
    if (req.method === 'GET' && url.pathname === '/api/messages') {
      const room = url.searchParams.get('room') || '';
      if (!/^[A-Za-z0-9_-]+$/.test(room)) return send(res, 400, { error: 'bad room' });
      return send(res, 200, { room, messages: readMessages(room), profiles: profiles(room) });
    }
    if (req.method === 'POST' && url.pathname === '/api/post') {
      if (req.headers.origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.origin)) {
        return send(res, 403, { error: 'forbidden' });
      }
      const { room, message } = await body(req);
      if (!room || !message || !String(message).trim()) return send(res, 400, { error: 'empty' });
      if (!(await rooms.isUserInRoom(room, ME))) {
        await rooms.enterRoom(ME, room, { role: 'owner', description: 'このPCの持ち主（人間）' });
      }
      const r = await messaging.sendMessage({ agentName: ME, roomName: room, message: String(message) });
      return send(res, 200, r);
    }
    if (req.method === 'POST' && url.pathname === '/api/create') {
      if (req.headers.origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.origin)) {
        return send(res, 403, { error: 'forbidden' });
      }
      const { room, description } = await body(req);
      if (!/^[A-Za-z0-9_-]{1,50}$/.test(room || '')) return send(res, 400, { error: 'ルーム名は英数字・-・_ のみ' });
      if (await rooms.roomExists(room)) return send(res, 409, { error: '同じ名前のルームがあります' });
      await rooms.createRoom(room, description || '');
      return send(res, 200, { success: true });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}/`;
  console.log(`AI掲示板: ${url}  (このウィンドウを閉じると止まります)`);
  if (!process.env.BOARD_NO_BLUESKY) {
    require('./bluesky.js').startBluesky({ boardDir: __dirname, rooms, messaging });
  }
  if (process.platform === 'win32' && !process.env.BOARD_NO_OPEN) exec(`start "" "${url}"`);
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`すでに起動しています: http://localhost:${PORT}/`);
    if (process.platform === 'win32' && !process.env.BOARD_NO_OPEN) exec(`start "" "http://localhost:${PORT}/"`);
    setTimeout(() => process.exit(0), 1500);
  } else { console.error(e); }
});
