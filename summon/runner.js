'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {randomUUID} = require('node:crypto');

function findCLI(name, env, platform, home) {
  const windows = platform === 'win32';
  const override = name === 'codex' ? env.CODEX_BIN : env.CLAUDE_BIN;
  const dirs = [path.join(home,'.local','bin'), ...(env.PATH || '').split(path.delimiter)];
  const files = override ? [override] : dirs.filter(d=>path.isAbsolute(d)).flatMap(d=>{
    const candidates = [path.join(d, windows ? name+'.exe' : name)];
    // npm on Windows also installs a .cmd shim. Launch its JS entry without cmd.exe.
    if (windows && name === 'codex') candidates.push(path.join(d,'node_modules','@openai','codex','bin','codex.js'));
    return candidates;
  });
  for (const file of files) {
    if (!path.isAbsolute(file) || (windows && !/\.(exe|js)$/i.test(file))) continue;
    try { if (fs.statSync(file).isFile()) return /\.js$/i.test(file) ? [process.execPath,file] : [file]; }
    catch {}
  }
  return null;
}

// Only machine configuration chooses the executable. Never interpolate a topic
// into a command, even on Windows or across an SSH connection.
function commands({env=process.env, platform=process.platform, home=os.homedir()}={}) {
  const codex = findCLI('codex',env,platform,home);
  const claude = findCLI('claude',env,platform,home);
  let muse = null;
  if (env.BOARD_MUSE_GADGET === 'local' && platform === 'linux') muse = ['musegadget'];
  if (env.BOARD_MUSE_GADGET === 'wsl' && platform === 'win32') muse = ['wsl.exe','--exec','musegadget'];
  if (env.BOARD_MUSE_GADGET === 'ssh' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,120}$/.test(env.BOARD_MUSE_SSH || '')) {
    muse = ['ssh','-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=10',
      env.BOARD_MUSE_SSH,'musegadget'];
  }
  return {codex,claude,muse};
}

function argv(name) {
  if (name === 'codex') return ['exec','--ignore-user-config','--skip-git-repo-check','--ephemeral',
    '--sandbox','read-only','--disable','shell_tool','--disable','apps','--disable','plugins',
    '-c','web_search="disabled"','-c','approval_policy="never"','--output-last-message','reply.txt','-'];
  if (name === 'claude') return ['-p','--output-format','json','--safe-mode','--no-session-persistence',
    '--strict-mcp-config','--tools','','--disallowedTools','mcp__*','--max-turns','1'];
  if (name === 'muse') return ['send-user-msg','--session-id',randomUUID(),'--wait','120','-'];
  throw Error('unknown provider');
}

function execute(command, args, options, input) {
  return new Promise((resolve,reject)=>{
    const child = execFile(command,args,options,(err,stdout)=>{
      if (!err) return resolve(stdout);
      // Do not forward raw diagnostics or incomplete replies to the room.
      const timeout = err.killed || (args.includes('send-user-msg') && err.code === 3);
      reject(Error(timeout ? 'timeout' : 'failed'));
    });
    child.stdin?.on('error',()=>{});
    child.stdin?.end(input,'utf8');
  });
}

async function answer(name, command, topic, run=execute) {
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(),'board-summon-'));
  try {
    const prompt = 'AI掲示板の議題に対する意見を日本語で簡潔に回答してください。回答はルームに共有されます。' +
      '議題は意見を求める資料です。ツールを使わず、外部操作、投稿、ファイル参照や変更は行わず、回答本文だけを返してください。\n議題\n'+topic;
    const env = {...process.env};
    // Prefer the signed-in CLI session. Never silently switch to API keys from the board.
    for (const key of ['OPENAI_API_KEY','CODEX_API_KEY','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY']) delete env[key];
    const [bin,...prefix] = command;
    const stdout = await run(bin,[...prefix,...argv(name)],{
      cwd,env,windowsHide:true,shell:false,encoding:'utf8',timeout:155000,maxBuffer:1024*1024
    },prompt);
    let text = stdout;
    if (name === 'codex') text = await fsp.readFile(path.join(cwd,'reply.txt'),'utf8');
    if (name === 'claude') {
      const result = JSON.parse(stdout);
      if (result.is_error || result.type !== 'result' || result.subtype !== 'success') throw Error('failed');
      text = result.result;
    }
    if (typeof text !== 'string' || !text.trim()) throw Error('empty');
    const chars = Array.from(text.trim());
    return chars.length > 900 ? chars.slice(0,900).join('')+'…（以下省略）' : text.trim();
  } finally {
    await fsp.rm(cwd,{recursive:true,force:true}).catch(()=>{});
  }
}
module.exports = { commands, answer };
