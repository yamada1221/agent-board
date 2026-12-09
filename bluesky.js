// Bluesky の投稿を掲示板のルームに転記する（公開APIを使用・ログイン不要）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed';
const DEFAULTS = {
  enabled: true,
  actor: 'yamada1221.bsky.social', // 転記するアカウント
  room: 'bluesky',                 // 転記先のルーム
  agentName: 'bluesky',            // 書き込む名前
  intervalMinutes: 5,              // 確認する間隔
  initialCount: 20,                // 初回に取り込む件数
  includeReposts: false,           // リポストも転記するか
  includeReplies: false            // 他人への返信も転記するか（自分のスレッドの続きは常に転記）
};

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function postUrl(post) {
  const rkey = post.uri.split('/').pop();
  return `https://bsky.app/profile/${post.author.handle}/post/${rkey}`;
}

function fmtDate(iso) {
  try {
    return new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch { return iso; }
}

function describeEmbed(embed) {
  const out = { images: [], notes: [] };
  if (!embed) return out;
  const t = embed.$type || '';
  if (t.startsWith('app.bsky.embed.images')) {
    out.images = (embed.images || []).map(i => ({ thumb: i.thumb, full: i.fullsize, alt: i.alt || '' }));
  } else if (t.startsWith('app.bsky.embed.video')) {
    out.notes.push('[動画]');
    if (embed.thumbnail) out.images.push({ thumb: embed.thumbnail, full: embed.thumbnail, alt: '動画' });
  } else if (t.startsWith('app.bsky.embed.external')) {
    const e = embed.external || {};
    out.notes.push(`[リンク] ${e.title || ''} ${e.uri || ''}`.trim());
  } else if (t.startsWith('app.bsky.embed.recordWithMedia')) {
    const m = describeEmbed(embed.media);
    out.images = m.images; out.notes.push(...m.notes);
    const q = describeEmbed(embed.record && { $type: 'app.bsky.embed.record#view', record: embed.record.record });
    out.notes.push(...q.notes);
  } else if (t.startsWith('app.bsky.embed.record')) {
    const r = embed.record || {};
    const text = r.value && r.value.text ? r.value.text.replace(/\s+/g, ' ').slice(0, 80) : '';
    const who = r.author ? '@' + r.author.handle : '';
    out.notes.push(`[引用 ${who}] ${text}`.trim());
  }
  return out;
}

// 画像を agent-board\images に保存する（Web画面の表示用・AIが開く用）
const IMAGE_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };

async function saveImages(imagesDir, uri, images) {
  if (!images || !images.length) return images;
  fs.mkdirSync(imagesDir, { recursive: true });
  const rkey = String(uri || '').split('/').pop().replace(/[^A-Za-z0-9_-]/g, '') || crypto.randomUUID();
  const out = [];
  for (let i = 0; i < images.length; i++) {
    const img = Object.assign({}, images[i]);
    if (!img.local) {
      const src = img.full || img.thumb;
      try {
        if (!/^https:\/\//.test(src || '')) throw new Error('bad url');
        const res = await fetch(src);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const type = (res.headers.get('content-type') || '').split(';')[0].trim();
        const name = `${rkey}-${i + 1}${IMAGE_EXT[type] || '.jpg'}`;
        fs.writeFileSync(path.join(imagesDir, name), Buffer.from(await res.arrayBuffer()));
        img.local = name;
        img.path = path.join(imagesDir, name);
      } catch { /* 保存できなくても転記は続ける（次回の起動時に再挑戦） */ }
    }
    out.push(img);
  }
  return out;
}

// 本文の「[画像n枚]」の下に、保存した画像の場所を書き添える
function imageLines(images) {
  return (images || []).filter(i => i.path).map(i => `画像: ${i.path}`);
}

function startBluesky({ boardDir, rooms, messaging, log = console.log }) {
  const imagesDir = path.join(boardDir, 'images');
  const cfgFile = path.join(boardDir, 'bluesky.json');
  const stateFile = path.join(boardDir, 'bluesky-state.json');
  if (!fs.existsSync(cfgFile)) fs.writeFileSync(cfgFile, JSON.stringify(DEFAULTS, null, 2), 'utf8');
  const cfg = Object.assign({}, DEFAULTS, readJson(cfgFile, {}));
  if (!cfg.enabled) { log('Bluesky転記: 無効（bluesky.json の enabled が false）'); return; }

  const state = readJson(stateFile, { seen: [], initialized: false });
  const seen = new Set(state.seen);
  let running = false;
  const status = { actor: cfg.actor, room: cfg.room, lastCheck: null, lastError: null, posted: 0 };

  const service = messaging.messageService;
  const toIso = (t) => { const d = new Date(t); return isNaN(d) ? new Date().toISOString() : d.toISOString(); };

  async function saveAtPostTime(data) {
    await service.storage.saveMessage(cfg.room, data);
    service.cache.clear(cfg.room);
  }

  // 以前に転記した分も、時刻を投稿時刻にそろえる（並び順は timestamp で決まるため）
  async function normalizeExisting() {
    const rel = `rooms/${cfg.room}/messages.jsonl`;
    const file = path.join(service.storage.dataDir, 'rooms', cfg.room, 'messages.jsonl');
    if (!fs.existsSync(file)) return;
    await service.lockService.withLock(rel, async () => {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim());
      let changed = 0;
      const out = lines.map(l => {
        let m; try { m = JSON.parse(l); } catch { return l; }
        const md = m.metadata;
        if (!md || md.source !== 'bluesky' || !md.createdAt) return l;
        const want = toIso(md.createdAt);
        if (m.timestamp === want) return l;
        md.importedAt = md.importedAt || m.timestamp;
        m.timestamp = want;
        changed++;
        return JSON.stringify(m);
      });
      if (changed) {
        fs.writeFileSync(file + '.tmp', out.join('\n') + '\n', 'utf8');
        fs.renameSync(file + '.tmp', file);
        log(`Bluesky転記: 既存の${changed}件の時刻を投稿時刻にそろえました`);
      }
    });
    service.cache.clear(cfg.room);
  }

  // 以前に転記した投稿の画像も保存し、本文に場所を書き添える
  async function backfillImages() {
    const rel = `rooms/${cfg.room}/messages.jsonl`;
    const file = path.join(service.storage.dataDir, 'rooms', cfg.room, 'messages.jsonl');
    if (!fs.existsSync(file)) return;
    const todo = new Map(); // id -> 保存後の images
    for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
      let m; try { m = JSON.parse(l); } catch { continue; }
      const md = m.metadata;
      if (!md || md.source !== 'bluesky' || !(md.images || []).some(i => !i.local)) continue;
      const saved = await saveImages(imagesDir, md.uri, md.images);
      if (saved.some(i => i.local)) todo.set(m.id, saved);
    }
    if (!todo.size) return;
    await service.lockService.withLock(rel, async () => {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim());
      const out = lines.map(l => {
        let m; try { m = JSON.parse(l); } catch { return l; }
        if (!todo.has(m.id)) return l;
        m.metadata.images = todo.get(m.id);
        const add = imageLines(m.metadata.images).filter(x => !m.message.includes(x));
        if (add.length) {
          const marker = /\[画像\d+枚\]/;
          m.message = marker.test(m.message)
            ? m.message.replace(marker, s => [s, ...add].join('\n'))
            : [m.message, ...add].join('\n');
        }
        return JSON.stringify(m);
      });
      fs.writeFileSync(file + '.tmp', out.join('\n') + '\n', 'utf8');
      fs.renameSync(file + '.tmp', file);
    });
    service.cache.clear(cfg.room);
    log(`Bluesky転記: 以前の${todo.size}件の画像を保存しました`);
  }

  async function ensureRoom() {
    if (!(await rooms.roomExists(cfg.room))) await rooms.createRoom(cfg.room, `Bluesky @${cfg.actor} の投稿の転記`);
    if (!(await rooms.isUserInRoom(cfg.room, cfg.agentName))) {
      await rooms.enterRoom(cfg.agentName, cfg.room, { role: 'feed', description: `Bluesky @${cfg.actor}` });
    }
  }

  async function check() {
    if (running) return;
    running = true;
    try {
      const limit = state.initialized ? 30 : Math.min(Math.max(cfg.initialCount, 1), 100);
      const filter = cfg.includeReplies ? 'posts_with_replies' : 'posts_and_author_threads';
      const url = `${API}?actor=${encodeURIComponent(cfg.actor)}&limit=${limit}&filter=${filter}`;
      const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
      if (!res.ok) throw new Error(`Bluesky API ${res.status}`);
      const data = await res.json();
      const items = (data.feed || []).filter(it => cfg.includeReposts || !it.reason);
      const fresh = items.filter(it => !seen.has(it.post.uri + (it.reason ? ':repost' : ''))).reverse(); // 古い順
      if (fresh.length) await ensureRoom();
      for (const it of fresh) {
        const p = it.post;
        const rec = p.record || {};
        const emb = describeEmbed(p.embed);
        emb.images = await saveImages(imagesDir, p.uri, emb.images);
        const head = it.reason ? `🔁 @${p.author.handle} の投稿をリポスト` : (rec.reply ? '↪ 返信' : '');
        const lines = [];
        if (head) lines.push(head);
        lines.push(rec.text || '');
        if (emb.images.length) lines.push(`[画像${emb.images.length}枚]`, ...imageLines(emb.images));
        lines.push(...emb.notes);
        lines.push(`（投稿 ${fmtDate(rec.createdAt || p.indexedAt)}）`);
        const message = lines.filter(Boolean).join('\n').slice(0, 1000);
        // 掲示板上の時刻（timestamp）を Bluesky の投稿時刻にそろえて保存する
        await saveAtPostTime({
          id: crypto.randomUUID(),
          agentName: cfg.agentName,
          message,
          timestamp: toIso(rec.createdAt || p.indexedAt),
          mentions: [],
          metadata: {
            importedAt: new Date().toISOString(),
            source: 'bluesky',
            url: postUrl(p),
            uri: p.uri,
            author: p.author.handle,
            createdAt: rec.createdAt || p.indexedAt,
            images: emb.images,
            repost: !!it.reason
          }
        });
        seen.add(p.uri + (it.reason ? ':repost' : ''));
        status.posted++;
      }
      state.initialized = true;
      state.seen = Array.from(seen).slice(-1000);
      fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
      status.lastCheck = new Date().toISOString();
      status.lastError = null;
      if (fresh.length) log(`Bluesky転記: ${fresh.length}件を #${cfg.room} に追加`);
    } catch (e) {
      status.lastError = e.message;
      log('Bluesky転記エラー: ' + e.message);
    } finally {
      running = false;
    }
  }

  log(`Bluesky転記: @${cfg.actor} → #${cfg.room}（${cfg.intervalMinutes}分ごと）`);
  normalizeExisting().catch(e => log('Bluesky転記: 時刻の整理に失敗 ' + e.message))
    .then(() => backfillImages().catch(e => log('Bluesky転記: 画像の保存に失敗 ' + e.message)))
    .then(check);
  setInterval(check, Math.max(1, cfg.intervalMinutes) * 60 * 1000);
  return { status, check };
}

module.exports = { startBluesky };
