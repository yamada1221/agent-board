'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');

const MAX_BYTES = 12 * 1024 * 1024;
const validRoom = room => typeof room === 'string' && /^[a-zA-Z0-9_-]+$/.test(room);
const month = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const filename = /^(?![. ])(?!con\.|nul\.|prn\.|aux\.|com\d\.|lpt\d\.)[^/\\:*?"<>|\x00-\x1f]{1,240}\.(?:png|jpe?g|webp|gif)$/i;
const types = { jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', webp:'image/webp', gif:'image/gif' };

function imageType(bytes) {
  if (bytes.length < 12) return null;
  if (bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (bytes.subarray(0,3).toString('hex') === 'ffd8ff') return 'jpg';
  if (/^GIF8[79]a$/.test(bytes.toString('latin1',0,6))) return 'gif';
  if (bytes.toString('latin1',0,4) === 'RIFF' && bytes.toString('latin1',8,12) === 'WEBP') return 'webp';
  return null;
}

function https(value) {
  try {
    const u = new URL(value);
    if (u.protocol === 'https:' && !u.username && !u.password) return u.href;
  } catch {}
  return '';
}

const blueskyMedia = new Set(['https://cdn.bsky.app','https://video.bsky.app']);

async function writeNew(file, bytes) {
  const handle = await fs.open(file,'wx',0o600);
  try {
    try { await handle.writeFile(bytes); }
    finally { await handle.close(); }
  } catch (err) {
    await fs.unlink(file).catch(()=>{});
    throw err;
  }
}

function createRoomImages({ dataDir, boardDir }) {
  const legacy = path.resolve(boardDir, 'images');
  const rooms = path.resolve(dataDir, 'rooms');

  // Accept only a leaf or a JST month and a leaf. Never pass a post's path to fs.
  function location(room, relative, old = false) {
    if (!validRoom(room) || typeof relative !== 'string') return null;
    const parts = relative.split('/');
    if (!filename.test(parts.at(-1)) || !(parts.length === 1 || (parts.length === 2 && month.test(parts[0])))) return null;
    const root = old ? legacy : rooms;
    const segments = old ? [room, ...parts] : [room, 'images', ...parts];
    const url = (old ? '/images/' : '/room-images/') + [room,...parts].map(encodeURIComponent).join('/');
    return {root, segments, url};
  }

  function localUrl(room, value, oldFlat = false) {
    if (!validRoom(room) || typeof value !== 'string' || !value.isWellFormed()) return '';
    const ref = value.replaceAll('\\','/').replace(/^\.\//,'');
    const roomDir = path.join(rooms, room, 'images').replaceAll('\\','/');
    const oldDir = legacy.replaceAll('\\','/');
    const starts = prefix => process.platform === 'win32'
      ? ref.toLowerCase().startsWith(prefix.toLowerCase()) : ref.startsWith(prefix);
    for (const prefix of [roomDir+'/', 'rooms/'+room+'/images/', '/room-images/'+room+'/']) {
      if (starts(prefix)) return location(room, ref.slice(prefix.length))?.url || '';
    }
    for (const prefix of [oldDir+'/', '/images/', 'agent-board/images/', 'images/']) {
      if (!starts(prefix)) continue;
      const rest = ref.slice(prefix.length);
      if (filename.test(rest)) return '/images/' + encodeURIComponent(rest);
      if (rest.startsWith(room+'/')) return location(room,rest.slice(room.length+1),true)?.url || '';
      return prefix === 'images/' ? location(room,rest)?.url || '' : '';
    }
    if (oldFlat && filename.test(ref)) return '/images/' + encodeURIComponent(ref);
    return location(room,ref)?.url || '';
  }

  // Compute previews for the web view only. Keep MCP messages and favorites on disk intact.
  function present(room, message, showImages = true) {
    const md = message.metadata || {};
    const attachments = Array.isArray(md.images) ? md.images : [];
    const previews = new Map();
    function add(value, alt = '', remote = '', oldFlat = false) {
      if (typeof value !== 'string') return false;
      const local = localUrl(room,value,oldFlat);
      const url = local || https(value);
      if (!url || (!previews.has(url) && previews.size >= 16)) return false;
      if (!previews.has(url)) {
        const full = local || https(remote) || url;
        const auto = !local && md.source === 'bluesky' && blueskyMedia.has(new URL(url).origin)
          && blueskyMedia.has(new URL(full).origin);
        previews.set(url, {url, full, external: !local && !auto, alt:String(alt || '').slice(0,500)});
      }
      return true;
    }
    if (showImages) for (const img of attachments) {
      if (typeof img === 'string') add(img);
      else if (img) {
        if (!add(img.path,img.alt) && !add(img.local, img.alt, '', true)) {
          add(img.thumb || img.full || img.url, img.alt, img.full);
        }
      }
    }
    let hidden = false;
    const lines = String(message.message || '').split(/\r?\n/).filter(line => {
      const marker = /^\s*画像\s*[:：]\s*(.+?)\s*$/.exec(line);
      if (marker) {
        const ref = marker[1].replace(/^["`]|["`]$/g,'');
        if (!showImages && (localUrl(room,ref) || attachments.some(img => img?.path === ref))) {
          hidden = true;
          return false;
        }
        if (showImages && add(ref)) return !localUrl(room,ref);
      }
      if (!showImages) return true;
      const plain = line.trim();
      if (/[\\/]/.test(plain) && localUrl(room,plain)) add(plain);
      for (const match of line.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)) add(match[2],match[1]);
      for (const match of line.matchAll(/(?:^|\s)(https:\/\/[^\s<>"`]+?\.(?:png|jpe?g|webp|gif)(?:\?[^\s<>"`]*)?)(?=$|\s)/gi)) add(match[1]);
      return true;
    });
    const displayText = lines.join('\n');
    if (!showImages) return {...message, displayText: hidden && !displayText.trim() ? '[画像あり]' : displayText};
    return { ...message, displayText, previews:[...previews.values()] };
  }

  // Refuse links/junctions anywhere below the configured directory.
  async function directory(root, segments, write) {
    if (write) await fs.mkdir(root,{recursive:true});
    let dir = await fs.realpath(root);
    if (path.relative(await fs.realpath(path.dirname(root)),dir) !== path.basename(root)) throw Error('unsafe root');
    for (const segment of segments) {
      dir = path.join(dir,segment);
      if (write) {
        try { await fs.mkdir(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('unsafe directory');
    }
    return dir;
  }

  async function read(pathname) {
    try {
      const old = pathname.startsWith('/images/');
      if (!old && !pathname.startsWith('/room-images/')) return null;
      const parts = pathname.split('/').slice(2).map(decodeURIComponent);
      if (parts.some(p=>p.includes('/') || p.includes('\\'))) return null;
      const entry = old && parts.length === 1 && filename.test(parts[0])
        ? {root:legacy,segments:parts} : location(parts[0],parts.slice(1).join('/'),old);
      if (!entry) return null;
      const name = entry.segments.at(-1);
      const dir = await directory(entry.root,entry.segments.slice(0,-1),false);
      const file = path.join(dir,name);
      const st = await fs.lstat(file);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) return null;
      const bytes = await fs.readFile(file);
      const type = types[imageType(bytes)];
      if (!type) return null;
      return {type,bytes};
    } catch { return null; }
  }

  async function save(room, bytes, date = new Date()) {
    const ext = imageType(bytes);
    if (!validRoom(room) || !ext) throw Error('対応していない画像です');
    const ym = new Date(date.getTime()+9*3600000).toISOString().slice(0,7);
    const local = ym + '/' + randomUUID() + '.' + ext;
    const {root,segments} = location(room,local);
    const dir = await directory(root,segments.slice(0,-1),true);
    const file = path.join(dir,segments.at(-1));
    await writeNew(file,bytes);
    return {local,path:file};
  }
  // Keep imports inside the directory available to the scheduled board reader.
  async function saveBluesky(uri, index, bytes) {
    const ext = imageType(bytes);
    if (!ext || !Number.isSafeInteger(index) || index < 1) throw Error('invalid image');
    const key = String(uri || '').split('/').pop().replace(/[^A-Za-z0-9_-]/g,'').slice(0,200) || randomUUID();
    const local = key + '-' + index + '.' + ext;
    const file = path.join(await directory(legacy,[],true),local);
    try { await writeNew(file,bytes); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const existing = await read('/images/'+local);
      if (!existing?.bytes.equals(bytes)) throw err;
    }
    return {local,path:file};
  }
  return {read, save, saveBluesky, present};
}

module.exports = { createRoomImages, MAX_BYTES, imageType, validRoom };
