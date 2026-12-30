'use strict';
const { createDashboard, normalizeSnapshot } = require('./dashboard');
const PROVIDERS = ['codex', 'claude', 'muse'];
const STALE_SECONDS = { codex: 300, claude: 300, muse: 11700 };
const READ_USAGE_TOOL = {
  name: 'agent_communication_get_usage',
  description: '入室済み参加者が全AIの残り使用量・リセット時刻・観測時刻・鮮度を読み取る。未取得・期限切れの残率は不明（null）。Claudeのpromotion.consumptionRateは対象プランの新しい消費の計上率（0.5なら半分）。remainingPercentは補正不要。担当切替は提案のみ。モデル呼び出しはしない。',
  inputSchema: {type:'object', properties:{roomName:{type:'string',description:'入室済みルーム名'}},required:['roomName'],additionalProperties:false}
};
function invalid(message) { return Object.assign(new Error(message), {code:-32602}); }
function requireParticipant(args, identity) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(k=>k !== 'roomName') ||
      typeof args.roomName !== 'string' || !/^[A-Za-z0-9_-]{1,50}$/.test(args.roomName)) {
    throw invalid('入室済みの roomName のみ指定してください');
  }
  const name = identity.resolveName(args.roomName);
  if (typeof name !== 'string' || !name.trim()) throw invalid('先にルームに入室してください');
}
function formatUsage(raw, now = Date.now()) {
  const providers = PROVIDERS.map(provider => {
    const p = Array.isArray(raw?.providers) && raw.providers.find(x=>x?.provider === provider);
    const unavailable = {provider, observedAt:null, ageSeconds:null, stale:null, staleAfterSeconds:STALE_SECONDS[provider], status:'unavailable', limits:[]};
    if (!p || !['ok','error'].includes(p.status)) return unavailable;
    try {
      const s = normalizeSnapshot(p, provider, now);
      const ageSeconds = Math.max(0, Math.floor((now-Date.parse(s.observedAt))/1000));
      return {
        ...s, ageSeconds, staleAfterSeconds:STALE_SECONDS[provider],
        stale: p.status === 'error' || ageSeconds > STALE_SECONDS[provider],
        status: p.status,
        limits: s.limits.map(l=>({...l, remainingPercent:l.expired ? null : Math.round((100-l.usedPercent)*1000)/1000}))
      };
    } catch { return unavailable; }
  });
  return {observedAt:new Date(now).toISOString(), providers};
}
// Always reuse the viewer's single process-wide cache via loopback.
// No input can change the host or port; do not follow redirects.
async function readViewer({port=process.env.BOARD_PORT || 8787, fetchImpl=fetch} = {}) {
  const n=Number(port);
  if (!Number.isInteger(n) || n<1 || n>65535) throw Error('invalid board port');
  const res=await fetchImpl('http://127.0.0.1:'+n+'/api/usage',{
    redirect:'error', cache:'no-store', signal:AbortSignal.timeout(20_000)
  });
  if (!res.ok) throw Error('viewer unavailable');
  const value=await res.json();
  if (!Array.isArray(value?.providers)) throw Error('invalid viewer response');
  return value;
}
function createUsageReader({dataDir, read=readViewer, now=Date.now}={}) {
  // If viewer is down, Claude/Muse snapshots remain readable. Do not spawn
  // Codex in another process (would defeat the shared 60s cache).
  const fallback=createDashboard({dataDir, now, readCodex:async()=>{throw Error('viewer unavailable');}});
  return async (args, identity) => {
    requireParticipant(args, identity);
    let raw;
    try { raw=await read(); } catch { raw=await fallback.get(); }
    return formatUsage(raw, now());
  };
}
module.exports={READ_USAGE_TOOL, createUsageReader, formatUsage, requireParticipant, readViewer};
