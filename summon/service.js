'use strict';
const {commands, answer} = require('./runner');
const providers = ['codex','claude','muse'];
const roomOK = name => typeof name === 'string' && /^[A-Za-z0-9_-]{1,50}$/.test(name);
const idOK = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
const reject = (status,error) => ({status,body:{error}});

function createSummon({rooms,messaging,owner,readRoom,tools=commands(),ask=answer,now=Date.now}) {
  const jobs = new Map();
  let busy = false, last = -Infinity;
  const available = Object.fromEntries(providers.map(name=>[name,!!tools[name]]));
  function view(job) {
    if (!job) return {available};
    const {id,room,startedAt,states} = job;
    // A normal post or an online indicator alone is not a reply to this question.
    if (Object.values(states).includes('waiting')) {
      let messages;
      try { messages = readRoom(room).messages; }
      catch { return {available,id,room,startedAt,states:{...states}}; }
      const start = messages.findIndex(m=>m.id===job.messageId);
      if (start >= 0) for (const m of messages.slice(start+1)) {
        const name = String(m.agentName).toLowerCase();
        if (states[name]==='waiting' && String(m.message).includes(job.tag)) states[name]='posted';
      }
    }
    return {available,id,room,startedAt,states:{...states}};
  }

  async function respond(job,name,topic) {
    let reply;
    try { reply = await ask(name,tools[name],topic); }
    catch (err) { job.states[name] = err.message === 'timeout' ? 'timeout' : 'failed'; return; }
    try {
      await messaging.sendMessage({agentName:name,roomName:job.room,message:job.tag+' '+reply,
        metadata:{summonId:job.id,replyTo:job.messageId,model:'召集・自動回答'}});
      job.states[name]='posted';
    } catch { job.states[name]='postFailed'; }
  }

  async function start(body) {
    const {id,room,topic} = body || {};
    if (!roomOK(room) || !idOK(id) || typeof topic!=='string' || !topic.trim() || topic.length>700 ||
        !topic.isWellFormed() || topic.includes('\0')) return reject(400,'ルームと議題を確認してください（700文字まで）。');
    const old = jobs.get(id);
    if (old) return old.room === room ? {status:200,body:view(old)} : reject(409,'召集IDが重複しています。');
    if (busy || now()-last < 20000) return reject(429,'召集処理中、または前回から20秒以内です。');
    busy = true;
    try {
      if (!await rooms.roomExists(room)) return reject(404,'ルームがありません。');
      if (!await rooms.isUserInRoom(room,owner)) {
        await rooms.enterRoom(owner,room,{role:'owner',description:'このPCの持ち主（人間）'});
      }
      const tag = '【召集 '+id.slice(0,8)+'】';
      const waiting = providers.filter(p=>!available[p]);
      const direct = providers.filter(p=>available[p]);
      const notice = waiting.length ? '\n'+waiting.map(p=>'@'+p).join(' ')+' 巡回時に「'+tag+'」を付けて回答してください。' : '';
      const result = await messaging.sendMessage({agentName:owner,roomName:room,
        message:tag+' '+topic.trim()+notice,metadata:{summonId:id,targets:providers}});
      last = now();
      const job = {id,room,tag,startedAt:last,messageId:result.messageId,
        states:Object.fromEntries(providers.map(p=>[p,available[p]?'running':'waiting']))};
      jobs.set(id,job);
      if (jobs.size>100) jobs.delete(jobs.keys().next().value);
      // Dispatch only here, never from messages, MCP, the status endpoint or a timer.
      void Promise.allSettled(direct.map(p=>respond(job,p,topic.trim()))).finally(()=>{busy=false;});
      return {status:202,body:view(job)};
    } catch {
      return reject(500,'召集を記録できませんでした。ルームを確認してください。');
    } finally {
      if (!jobs.has(id)) busy=false;
    }
  }

  return async function handle(req,url,body) {
    const h = req.headers;
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(h.host || '') ||
        (h['sec-fetch-site'] && h['sec-fetch-site']!=='same-origin') ||
        (h.origin && h.origin!=='http://'+h.host)) return reject(403,'forbidden');
    if (req.method==='GET') {
      const room = url.searchParams.get('room');
      if (!roomOK(room)) return reject(400,'bad room');
      const job = Array.from(jobs.values()).reverse().find(j=>j.room===room);
      return {status:200,body:{...view(job),busy,retryIn:Math.max(0,Math.ceil((last+20000-now())/1000))}};
    }
    if (req.method!=='POST') return reject(405,'method not allowed');
    if (h.origin!=='http://'+h.host || h['x-board-summon']!=='1' ||
        !/^application\/json(?:;|$)/i.test(h['content-type'] || '')) return reject(403,'forbidden');
    let data;
    try { data = await body(req); } catch { return reject(400,'invalid JSON'); }
    return start(data);
  };
}

module.exports={createSummon};
