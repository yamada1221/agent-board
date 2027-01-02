'use strict';
const {commands, answer, replyGuide, SEARCH_GUIDE} = require('./runner');
const providers = ['codex','claude','muse'];
const roomOK = name => typeof name === 'string' && /^[A-Za-z0-9_-]{1,50}$/.test(name);
const idOK = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
const reject = (status,error) => ({status,body:{error}});
const validText = s => typeof s==='string' && s.length<=700 && s.isWellFormed() && !s.includes('\0');

// readRoom returns chronological messages. A new rules post replaces the old one,
// including when the new section is empty. Never forward the following profile.
function latestRules(messages, owner = 'yaoroz') {
  const post = messages.findLast(m => m.agentName===owner && m.metadata?.type!=='system' &&
    typeof m.message==='string' && m.message.startsWith('【決まり】'));
  if (!post) return '';
  // Match a heading only after a line break, never inside the first line.
  const section = post.message.split(/[\r\n][^\S\r\n]*【[^】\r\n]+】/,1)[0].trimEnd();
  return section === '【決まり】' ? '' : section;
}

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

  async function respond(job,name,question) {
    let reply;
    try { reply = await ask(name,tools[name],question); }
    catch (err) { job.states[name] = err.message === 'timeout' ? 'timeout' : 'failed'; return; }
    try {
      await messaging.sendMessage({agentName:name,roomName:job.room,message:job.tag+' '+reply,
        metadata:{summonId:job.id,replyTo:job.messageId,model:'召集・自動回答',...(question.search && {search:true})}});
      job.states[name]='posted';
    } catch { job.states[name]='postFailed'; }
  }

  async function start(body) {
    const {id,room,topic,context='',search=false} = body || {};
    if (!roomOK(room) || !idOK(id) || !validText(topic) || !topic.trim() || !validText(context))
      return reject(400,'ルームと質問、補足を確認してください（各700文字まで）。');
    if (typeof search !== 'boolean') return reject(400,'検索の指定を確認してください。');
    const old = jobs.get(id);
    if (old) return old.room === room ? {status:200,body:view(old)} : reject(409,'召集IDが重複しています。');
    if (busy || now()-last < 20000) return reject(429,'召集処理中、または前回から20秒以内です。');
    busy = true;
    try {
      if (!await rooms.roomExists(room)) return reject(404,'ルームがありません。');
      let rules;
      try { rules = latestRules(readRoom('readme').messages,owner); }
      catch { return reject(503,'readmeを読み取れませんでした。時間をおいて再度お試しください。'); }
      const question = {topic,context:context.trim() ? context : '',rules,...(search && {search:true})};
      if (!await rooms.isUserInRoom(room,owner)) {
        await rooms.enterRoom(owner,room,{role:'owner',description:'このPCの持ち主（人間）'});
      }
      const tag = '【召集 '+id.slice(0,8)+'】';
      const waiting = providers.filter(p=>!available[p]);
      const direct = providers.filter(p=>available[p]);
      const notice = waiting.length ? '\n\n'+waiting.map(p=>'@'+p).join(' ')+' 「'+tag+'」を付けて回答してください。\n'+
        replyGuide(rules)+(search ? '\n'+SEARCH_GUIDE+'\nこの返信と検索以外の外部操作、ファイルの参照や変更は行わないでください。'
          : '\nこの返信以外の外部操作、検索、ファイルの参照や変更は行わないでください。')+
        // They reply in the room after the others, unlike the direct calls.
        '\n先に他のAIの回答を読まずに答えてください。目に入っても、内容や言い回しを合わせたり避けたりしないでください。' : '';
      const message = tag+' '+topic+(question.context ? '\n\n【補足】\n'+question.context : '')+
        (search ? '\n\n（検索を許可）' : '')+notice;
      if (Array.from(message).length>10000) return reject(400,'【決まり】を含めた召集投稿が1万文字を超えています。');
      const result = await messaging.sendMessage({agentName:owner,roomName:room,
        message,metadata:{summonId:id,targets:providers,...(search && {search:true})}});
      last = now();
      const job = {id,room,tag,startedAt:last,messageId:result.messageId,
        states:Object.fromEntries(providers.map(p=>[p,available[p]?'running':'waiting']))};
      jobs.set(id,job);
      if (jobs.size>100) jobs.delete(jobs.keys().next().value);
      // Dispatch only here, never from messages, MCP, the status endpoint or a timer.
      void Promise.allSettled(direct.map(p=>respond(job,p,question))).finally(()=>{busy=false;});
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
      const status = {...view(job),busy,retryIn:Math.max(0,Math.ceil((last+20000-now())/1000))};
      if (url.searchParams.get('preview')==='1') {
        try { status.rules = latestRules(readRoom('readme').messages,owner); }
        catch { return reject(503,'readmeを読み取れませんでした。'); }
      }
      return {status:200,body:status};
    }
    if (req.method!=='POST') return reject(405,'method not allowed');
    if (h.origin!=='http://'+h.host || h['x-board-summon']!=='1' ||
        !/^application\/json(?:;|$)/i.test(h['content-type'] || '')) return reject(403,'forbidden');
    let data;
    try { data = await body(req); } catch { return reject(400,'invalid JSON'); }
    return start(data);
  };
}

module.exports={createSummon,latestRules};
