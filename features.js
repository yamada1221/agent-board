'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Preserve the original installation's defaults. Add new options with false
// so upgrades do not silently enable them for users who chose basic mode.
const defaults = Object.freeze({
  images:true, favorites:true, models:true, summon:true, usage:true, history:true, bluesky:true, calendar:false
});
const keys = Object.keys(defaults);
const off = Object.fromEntries(keys.map(key => [key, false]));

// UI writes must still contain exactly the keys supported by this viewer.
function valid(flags) {
  return flags && typeof flags === 'object' && !Array.isArray(flags) &&
    Object.keys(flags).length === keys.length &&
    keys.every(k => Object.hasOwn(flags,k) && typeof flags[k] === 'boolean') &&
    (!flags.history || flags.usage);
}

function readSettings(dir, initialCalendar = false) {
  const file = path.join(dir,'features.json');
  try {
    const stored = JSON.parse(fs.readFileSync(file,'utf8'));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw Error('invalid features');
    const flags = {...defaults};
    for (const key of keys) {
      if (Object.hasOwn(stored,key)) flags[key] = stored[key];
    }
    if (!flags.usage && !Object.hasOwn(stored,'history')) flags.history = false;
    if (!valid(flags)) throw Error('invalid features');
    // Keep newer keys out of active flags and the HTTP response.
    const extra = Object.fromEntries(Object.entries(stored).filter(([key]) => !Object.hasOwn(defaults,key)));
    return {flags,extra};
  } catch (e) {
    if (e.code === 'ENOENT') return {flags:{...defaults,calendar:initialCalendar}};
    // Do not silently start collectors or enable extra tools on a read error.
    return {flags:{...off}, warning:'features.json を読み込めないため、追加機能を停止しました。ファイルを確認してビューアを再起動してください。'};
  }
}

function createSettings(dir, boardDir, env) {
  const file = path.join(dir,'features.json');
  const locked = {};
  // Keep an existing standalone calendar running only if no feature preferences
  // have been saved. A seven-option file (including basic mode) stays opted out.
  const calendarLock = env.BOARD_NO_CALENDAR ? '環境変数 BOARD_NO_CALENDAR で停止中'
    : require('./calendar/index.js').lockReason(dir);
  if (calendarLock) locked.calendar = calendarLock;
  const read = () => readSettings(dir, !calendarLock);
  if (env.BOARD_NO_BLUESKY) locked.bluesky = '環境変数 BOARD_NO_BLUESKY で停止中';
  else {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(boardDir,'bluesky.json'),'utf8'));
      if (Object.hasOwn(cfg,'enabled') && !cfg.enabled) locked.bluesky = 'bluesky.json で停止中';
    } catch (e) {
      if (e.code !== 'ENOENT') locked.bluesky = 'bluesky.json を確認してください';
    }
  }
  function snapshot({flags,warning}) {
    const active = {...flags};
    for (const key of Object.keys(locked)) active[key] = false;
    const revision = keys.map(k => Number(flags[k])).join('');
    return {flags:active, revision, locked, warning, noPoll:!!env.BOARD_NO_USAGE_POLL};
  }
  let state = snapshot(read());
  function save(input) {
    if (!valid(input?.flags)) return {status:400, error:'機能の選択が正しくありません'};
    const before = read();
    if (before.warning || state.warning) return {status:409,error:before.warning || state.warning};
    if (input.revision !== snapshot(before).revision) {
      return {status:409,error:'設定が変更されました。画面を再読み込みして選び直してください。'};
    }
    const flags = {...input.flags};
    // Only an explicit basic-only or single-feature preset clears a temporarily locked preference.
    for (const key of Object.keys(locked)) {
      flags[key] = input.clearLocked === true ? false : before.flags[key];
    }
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(tmp,JSON.stringify({...before.extra,...flags},null,2)+'\n',{flag:'wx',mode:0o600});
      fs.renameSync(tmp,file);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      return {status:500,error:'機能設定を保存できませんでした'};
    }
    state = snapshot({flags});
    return {status:200,state};
  }
  return { get current() {return state;}, save };
}

module.exports = {createSettings,readSettings,defaults};
