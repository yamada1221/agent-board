#!/usr/bin/env node
'use strict';
// Claude Code の statusLine に claude-statusline.js を登録するための確認・設定ツール。
//
//   node usage-dashboard/claude-setup.js           今の設定を確認して、設定例を表示するだけ（何も変えない）
//   node usage-dashboard/claude-setup.js --apply   statusLine がまだ無いときだけ追加する（元のファイルは控えを残す）
//
// すでに別の statusLine があるときは、--apply でも書き換えない。残したまま使う方法を表示する。

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SCRIPT = path.join(__dirname, 'claude-statusline.js');

function settingsFile(env = process.env) {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(dir, 'settings.json');
}

// Windows では Git Bash と PowerShell のどちらでも動くよう、区切りを / にして引用符でくくる
function statusLineCommand(script = SCRIPT) {
  return `node "${script.replace(/\\/g, '/')}"`;
}

function isOurs(statusLine) {
  return !!statusLine && typeof statusLine.command === 'string' && /claude-statusline\.js/.test(statusLine.command);
}

/**
 * 設定ファイルを調べる。
 * state: 'missing'（ファイルが無い）| 'invalid'（JSON として読めない）| 'none'（statusLine が無い）
 *      | 'ours'（登録済み）| 'other'（別の statusLine がある）
 */
function inspect(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { state: 'missing', settings: {} };
    return { state: 'invalid', error: e.code || e.message };
  }
  let settings;
  try { settings = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { return { state: 'invalid', error: e.message }; }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { state: 'invalid', error: 'not an object' };
  if (settings.statusLine == null) return { state: 'none', settings, text };
  return { state: isOurs(settings.statusLine) ? 'ours' : 'other', settings, text };
}

function timestamp(d = new Date()) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
}

/** statusLine が無いときだけ追加する。戻り値は inspect と同じ state に 'added' を加えたもの */
function apply(file, { script = SCRIPT, now = new Date() } = {}) {
  const info = inspect(file);
  if (info.state !== 'missing' && info.state !== 'none') return { ...info, added: false };
  const settings = { ...info.settings, statusLine: { type: 'command', command: statusLineCommand(script) } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup = null;
  if (info.state === 'none') {
    backup = `${file}.bak-${timestamp(now)}`;
    fs.writeFileSync(backup, info.text, { encoding: 'utf8', flag: 'wx' });
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return { state: info.state, added: true, backup };
}

function snippet(script = SCRIPT) {
  return JSON.stringify({ statusLine: { type: 'command', command: statusLineCommand(script) } }, null, 2);
}

function main(argv = process.argv.slice(2), log = console.log) {
  const file = settingsFile();
  const wantApply = argv.includes('--apply');
  const info = wantApply ? apply(file) : inspect(file);
  log(`設定ファイル: ${file}`);
  switch (info.state) {
    case 'ours':
      log('すでに登録されています。Claude Code を使うと、使用量が保存されます。');
      break;
    case 'other':
      log('すでに別の statusLine が設定されているため、書き換えていません。');
      log(`今の設定: ${info.settings.statusLine.command || JSON.stringify(info.settings.statusLine)}`);
      log('今の表示を残したまま使うには、command の先頭に次を足して、元のコマンドを -- の後ろに続けます:');
      log(`  ${statusLineCommand()} -- <今のコマンド>`);
      log('詳しくは usage-dashboard/CLAUDE-SETUP.md を見てください。');
      break;
    case 'invalid':
      log(`設定ファイルを読めなかったため、何も変えていません（${info.error}）。`);
      log('次の内容を手で足してください:');
      log(snippet());
      break;
    default:
      if (info.added) {
        log('statusLine を追加しました。' + (info.backup ? `元のファイルの控え: ${info.backup}` : ''));
        log('Claude Code を開き直すと、使用量が保存されるようになります。');
      } else {
        log('statusLine はまだ設定されていません。次の内容を足すか、--apply を付けて実行してください:');
        log(snippet());
      }
  }
  return info;
}

if (require.main === module) {
  try { main(); } catch (e) {
    console.error(`設定できませんでした: ${e.code || e.message}`);
    process.exitCode = 1;
  }
}

module.exports = { settingsFile, statusLineCommand, inspect, apply, snippet, isOurs, main };
