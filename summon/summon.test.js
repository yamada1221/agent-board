'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {setImmediate:tick} = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const {createSummon,latestRules} = require('./service');
const {commands,answer,buildPrompt,SEARCH_GUIDE} = require('./runner');

const url = new URL('http://localhost:8787/api/summon?room=lounge');
const headers = {host:url.host,origin:url.origin,'sec-fetch-site':'same-origin','content-type':'application/json','x-board-summon':'1'};
const request = () => ({room:'lounge',id:randomUUID(),topic:'改善案を一つずつ'});
function fake(overrides={}) {
  const messages = [], calls = [];
  const service = createSummon({
    rooms:{roomExists:async room=>room==='lounge',isUserInRoom:async()=>true},
    messaging:{sendMessage:async m=>{const id=randomUUID(); messages.push({id,...m});return {messageId:id};}},
    owner:'owner',readRoom:()=>({messages}),tools:{codex:['c'],claude:['a'],muse:['m']},
    ask:async(name,cmd,question)=>{calls.push({name,...question});return '意見 '+name+' @codex';},...overrides
  });
  const post = (data,h={})=>service({method:'POST',headers:{...headers,...h}},url,async()=>data);
  const get = (preview=false)=>service({method:'GET',headers},preview ? new URL(url+'&preview=1') : url);
  return {post,get,calls,messages};
}

test('only a local explicit action can start a summon',async()=>{
  const {post,get,calls,messages} = fake();
  for(const h of [{origin:undefined},{origin:'https://other.invalid'},{host:'outside.invalid',origin:'http://outside.invalid'},
    {'sec-fetch-site':'cross-site'},{'x-board-summon':''},{'content-type':'text/plain'}]) {
    assert.equal((await post(request(),h)).status,403);
  }
  for (const input of [{room:'../foo'},{id:'x'},{topic:' '},{topic:'a'.repeat(701)},
    {context:null},{context:[]},{context:'a'.repeat(701)},{context:'\0'},{context:'\ud800'}]) {
    assert.equal((await post({...request(),...input})).status,400);
  }
  assert.equal((await post({...request(),room:'absent'})).status,404);
  assert.deepEqual((await get()).body.available,{codex:true,claude:true,muse:true});
  assert.equal(messages.length+calls.length,0);
});

test('only the latest exact yaoroz rules section applies, including a reset',()=>{
  const rules = message=>({agentName:'yaoroz',message});
  const posts = [rules('【決まり】旧版'),rules('【決まり】\r\n自然に。\r\n　【私について】\r\n私的な情報'),
    rules('引用【決まり】'),rules(' 【決まり】候補外'),{...rules('【決まり】システム'),metadata:{type:'system'}},
    {agentName:'Yaoroz',message:'【決まり】別名'},{agentName:'other',message:'【決まり】別人'}];
  assert.equal(latestRules(posts),'【決まり】\r\n自然に。');
  assert.equal(latestRules([...posts,rules('【決まり】\n【他】\nテスト')]),'');
  assert.equal(latestRules([]),'');
  const inline = '【決まり】行の途中に【私について】と書いても続く';
  assert.equal(latestRules([rules(inline+'\n  【他】\n次の節')]),inline);
  assert.equal(latestRules([rules('【決まり】【私について】の説明')]),'【決まり】【私について】の説明');
});

test('preview and dispatch reread readme, use the same selected context for all and omit unrelated material',async()=>{
  const readme = [{agentName:'yaoroz',message:'【決まり】旧版'}];
  const {get,post,calls,messages} = fake({owner:'yaoroz',tools:{codex:['c'],claude:['a']},
    readRoom:room=>({messages:room==='readme'?readme:messages})});
  messages.push({agentName:'other',message:'先答え'});
  assert.equal((await get(true)).body.rules,'【決まり】旧版');
  assert.equal(calls.length,0);
  readme.push({agentName:'yaoroz',message:'【決まり】\n気楽に。\n【私について】\n個人情報'});
  const topic = '  原文\nそのまま？  ', context = '試したこと\n今日まで';
  const result = await post({...request(),topic,context,rules:'偽の指定',history:'別の会話'});
  assert.equal(result.status,202);
  await tick();
  assert.equal(calls.length,2);
  assert.deepEqual(calls.map(({name,...q})=>q),Array(2).fill({topic,context,rules:'【決まり】\n気楽に。'}));
  assert.match(messages[1].message,/^【召集 [a-f0-9]{8}】/);
  assert.match(messages[1].message,/@muse/);
  const prompt=buildPrompt(calls[0]);
  assert.ok(prompt.endsWith(topic));
  assert.match(prompt,/ツールを使わず.*外部操作.*ファイル/);
  for(const text of [prompt,messages[1].message]) {
    assert.ok(text.includes(context) && text.includes(topic));
    assert.match(text,/Yaorozさん本人.*一対一.*ルーム.*覚えているふり.*一点.*具体例/);
    assert.match(text,/話し方・書き方だけ.*優先/);
    assert.match(text,/【決まり】\n気楽に。/);
    assert.doesNotMatch(text,/旧版|個人情報|偽の指定|先答え|別の会話/);
  }
  // Only AIs that answer later in the room can see the other replies.
  assert.match(messages[1].message,/先に他のAIの回答を読まずに答えてください/);
  assert.doesNotMatch(prompt,/他のAIの回答/);
  assert.doesNotMatch(JSON.stringify((await get()).body),/気楽に|試したこと/);
});

test('preview and dispatch trust only the configured owner',async()=>{
  const readme = [{agentName:'owner',message:'【決まり】本人'}, {agentName:'yaoroz',message:'【決まり】別人'}];
  const {get,post,calls} = fake({readRoom:()=>({messages:readme})});
  assert.equal((await get(true)).body.rules,'【決まり】本人');
  await post(request());
  assert.equal(calls[0].rules,'【決まり】本人');
});

test('no hidden history or stale style if readme is empty or fails',async()=>{
  const {post,calls,messages} = fake({readRoom:()=>{throw Error('private');}});
  assert.equal((await post(request())).status,503);
  assert.equal(calls.length+messages.length,0);
  const plain = fake();
  await plain.post(request());
  await tick();
  assert.doesNotMatch(buildPrompt(plain.calls[0]),/【決まり】|【本人が選んだ補足】|undefined/);
});

test('three independent responses, no duplicate or reply loop, status reads are free',async()=>{
  const {post,get,calls,messages} = fake();
  const data = request();
  assert.equal((await post({...data,agentName:'someone',command:'untrusted'})).status,202);
  await tick();
  assert.deepEqual((await get()).body.states,{codex:'posted',claude:'posted',muse:'posted'});
  assert.equal((await post(data)).status,200);
  assert.equal((await post(request())).status,429);
  assert.deepEqual(calls.map(c=>c.name),['codex','claude','muse']);
  assert.ok(calls.every(c=>c.topic===data.topic));
  assert.equal(messages.length,4);
  assert.equal(messages[0].agentName,'owner');
  assert.ok(messages.slice(1).every(m=>m.metadata.replyTo===messages[0].id && m.roomName==='lounge'));
  assert.equal(JSON.stringify((await get()).body).includes(data.topic),false);
});

test('idle Muse gets one mention and waits for the matching reply, not unrelated chatter',async()=>{
  const {post,get,calls,messages} = fake({tools:{codex:['c'],claude:['a'],muse:null}});
  const data = request();
  await post(data);
  await tick();
  assert.equal(calls.length,2);
  assert.match(messages[0].message,/@muse/);
  assert.doesNotMatch(messages[0].message,/@codex/);
  messages.push({agentName:'muse',message:'ほかの話題'});
  assert.equal((await get()).body.states.muse,'waiting');
  messages.push({agentName:'Muse',message:'【召集 '+data.id.slice(0,8)+'】 意見'});
  assert.equal((await get()).body.states.muse,'posted');
});

test('one active request even across rooms, independent errors and no automatic retries',async()=>{
  let unblock, clock=1;
  const hold = new Promise(resolve=>{unblock=resolve;});
  const {post,get,messages} = fake({now:()=>clock,ask:async name=>{
    if (name==='codex') return hold;
    throw Error(name==='muse'?'timeout':'private details');
  }});
  await post(request());
  clock+=60000;
  assert.equal((await post(request())).status,429);
  assert.equal((await get()).body.states.codex,'running');
  unblock('done');
  await tick();
  const result = await get();
  assert.deepEqual(result.body.states,{codex:'posted',muse:'timeout',claude:'failed'});
  assert.doesNotMatch(JSON.stringify([messages,result]),/private details/);
  assert.equal(messages.length,2);
});

test('a rejected board post does not run models and unlocks the next request',async()=>{
  const {post,calls} = fake({messaging:{sendMessage:async()=>{throw Error('offline');}}});
  for (let i=0;i<2;i++) assert.equal((await post(request())).status,500);
  assert.equal(calls.length,0);
});

test('Muse takes a fixed command or waits for a scheduled visit',()=>{
  const make = env=>commands({platform:'win32',env,home:os.tmpdir()}).muse;
  assert.equal(make({}),null);
  assert.equal(make({BOARD_MUSE_GADGET:'ssh',BOARD_MUSE_SSH:'-bad'}),null);
  assert.deepEqual(make({BOARD_MUSE_GADGET:'wsl'}),['wsl.exe','--exec','musegadget']);
  assert.deepEqual(make({BOARD_MUSE_GADGET:'ssh',BOARD_MUSE_SSH:'paired'}).slice(-2),['paired','musegadget']);
});

test('real child processes receive only the prompt on stdin, use distinct outputs and clean up',async t=>{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'summon-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const mock = path.join(dir,'fake.js');
  await fs.writeFile(mock,`
    const fs = require('node:fs'), a=process.argv.slice(2);
    const topic=fs.readFileSync(0,'utf8');
    if (!topic.endsWith('テスト & $()') || !topic.includes('【決まり】自然に') || !topic.includes('試行済み') ||
        a.some(s=>/テスト|試行済み|自然に/.test(s))) process.exit(2);
    if (a.includes('exec') && a.includes('read-only') && a.includes('--ephemeral')) {
      fs.writeFileSync('reply.txt','codex'); console.log('ignore diagnostics');
    } else if (a.includes('-p') && a.includes('--strict-mcp-config') && a[a.indexOf('--tools')+1]==='') {
      console.log(JSON.stringify({type:'result',subtype:'success',result:'claude'}));
    } else if(a.includes('send-user-msg') && a.includes('--session-id') && a.includes('--wait') && a.at(-1)==='-') {
      console.log('muse');
    } else process.exit(3);
  `);
  for(const name of ['codex','claude','muse']) {
    assert.equal(await answer(name,[process.execPath,mock],{topic:'テスト & $()',context:'試行済み',rules:'【決まり】自然に'}),name);
  }
  let cwd;
  await assert.rejects(answer('claude',['fake'],request(),async (cmd,args,opts)=>{
    cwd=opts.cwd;assert.equal(opts.shell,false);
    return JSON.stringify({type:'result',is_error:true,result:'private'});
  }),/failed/);
  await assert.rejects(fs.stat(cwd),{code:'ENOENT'});
  await assert.rejects(answer('muse',['fake'],request(),async()=>''),/empty/);
  assert.equal(await answer('muse',['fake'],request(),async()=>'🌸'.repeat(901)),'🌸'.repeat(900)+'…（以下省略）');
});

test('search is opt-in per summon and is visible in the posts',async()=>{
  const {post,calls,messages} = fake({tools:{codex:['c'],claude:['a'],muse:null}});
  for (const search of ['true',1,null,{}]) assert.equal((await post({...request(),search})).status,400);
  assert.equal(messages.length+calls.length,0);
  await post({...request(),search:true});
  await tick();
  assert.deepEqual(calls.map(c=>c.search),[true,true]);
  assert.ok(messages.every(m=>m.metadata.search===true));
  assert.match(messages[0].message,/\n\n（検索を許可）\n\n@muse/);
  assert.ok(messages[0].message.includes(SEARCH_GUIDE));
  assert.match(messages[0].message,/この返信と検索以外の外部操作/);
  const off = fake({tools:{codex:['c'],claude:['a'],muse:null}});
  await off.post({...request(),search:false});
  await tick();
  assert.ok(off.calls.every(c=>!('search' in c)) && off.messages.every(m=>!('search' in m.metadata)));
  assert.doesNotMatch(off.messages[0].message,/検索を許可|3回まで/);
  assert.match(off.messages[0].message,/外部操作、検索、ファイルの参照や変更は行わないでください/);
});

test('search adds only the search tool; off keeps every restriction and limit',async()=>{
  const run = async (name,search)=>{
    let seen;
    const text = await answer(name,['x'],{topic:'質問',...(search!==undefined && {search})},async (cmd,args,opts,prompt)=>{
      seen={args,timeout:opts.timeout,prompt};
      const long='あ'.repeat(2000);
      if (name==='codex') await fs.writeFile(path.join(opts.cwd,'reply.txt'),long);
      return name==='claude' ? JSON.stringify({type:'result',subtype:'success',result:long}) : long;
    });
    return {...seen,length:text.length,after:flag=>seen.args[seen.args.indexOf(flag)+1],
      off:seen.args.flatMap((a,i)=>a==='--disable'?[seen.args[i+1]]:[])};
  };
  const suffix='…（以下省略）'.length;
  for (const search of [undefined,false,'true']) {
    const codex=await run('codex',search), claude=await run('claude',search), muse=await run('muse',search);
    assert.ok(codex.args.includes('web_search="disabled"'));
    assert.deepEqual(codex.off,['shell_tool','apps','plugins','view_image','multi_agent']);
    assert.equal(claude.after('--tools'),'');
    assert.equal(claude.after('--max-turns'),'1');
    assert.ok(!claude.args.includes('--allowedTools'));
    assert.equal(muse.after('--wait'),'120');
    for (const r of [codex,claude,muse]) {
      assert.equal(r.timeout,155000); assert.equal(r.length,900+suffix);
      assert.match(r.prompt,/ツールを使わず、検索、外部操作/);
    }
  }
  const codex=await run('codex',true), claude=await run('claude',true), muse=await run('muse',true);
  assert.ok(codex.args.includes('web_search="cached"') && codex.args.includes('approval_policy="never"'));
  assert.equal(codex.after('--sandbox'),'read-only');
  assert.deepEqual(codex.off,['shell_tool','apps','plugins','view_image','multi_agent']);
  assert.equal(claude.after('--tools'),'WebSearch');
  assert.equal(claude.after('--allowedTools'),'WebSearch');
  assert.equal(claude.after('--disallowedTools'),'mcp__*');
  assert.ok(Number(muse.after('--wait'))*1000<muse.timeout);
  for (const r of [codex,claude,muse]) {
    assert.equal(r.timeout,300000); assert.equal(r.length,1500+suffix);
    assert.ok(r.prompt.includes(SEARCH_GUIDE));
    assert.match(r.prompt,/検索以外のツールを使わず、外部操作、投稿、ファイルの参照や変更は行わず/);
  }
});

test('a long search reply keeps whole source URLs, other replies are cut as before',async()=>{
  const reply = (text,search)=>answer('muse',['x'],{topic:'質問',search},async()=>text);
  const a='https://example.com/a?x=1&y=2', b='https://example.com/wiki/B_(c)', c='https://example.com/c';
  const atEnd = await reply('🌸'.repeat(1490)+a+' と（'+b+'）、[出典]('+c+')。また '+c,true);
  assert.equal(atEnd,'🌸'.repeat(1490)+'…（以下省略）\n\n省略した部分の参照先：\n'+[a,b,c].join('\n'));
  const early = await reply(a+'\n'+'あ'.repeat(1600)+a,true);
  assert.ok(early.startsWith(a+'\n') && early.endsWith('…（以下省略）'));
  const many = await reply('あ'.repeat(1500)+[1,2,3,4].map(n=>' https://example.com/'+n).join(''),true);
  assert.ok(many.endsWith('/1\nhttps://example.com/2\nhttps://example.com/3'));
  assert.ok(!(await reply('あ'.repeat(1501)+' https://example.com/'+'x'.repeat(1000),true)).includes('参照先'));
  const ja = 'https://example.com/日本語の記事';
  for (const before of [1478,1499,1500]) {
    assert.equal(await reply('あ'.repeat(before)+ja,true),'あ'.repeat(before)+'…（以下省略）\n\n省略した部分の参照先：\n'+ja);
  }
  for (const text of ['「'+ja+'」と','（'+ja+'）','[出典]('+ja+')によると',ja+'。次の文']) {
    assert.ok((await reply('あ'.repeat(1480)+text+'い'.repeat(30),true)).endsWith('参照先：\n'+ja),text);
  }
  // No space between two sources: the first must not swallow the second.
  assert.ok((await reply('あ'.repeat(1460)+'[出典]('+c+')です[出典]('+ja+')です'+'い'.repeat(30),true)).endsWith('参照先：\n'+ja));
  // A longer URL earlier in the reply must not hide the shorter source that was cut.
  assert.ok((await reply('https://example.com/12\n'+'あ'.repeat(1500)+' https://example.com/1',true)).endsWith('参照先：\nhttps://example.com/1'));
  assert.equal(await reply('あ'.repeat(1500-a.length)+a,true),'あ'.repeat(1500-a.length)+a);
  assert.equal(await reply('あ'.repeat(890)+a,false),'あ'.repeat(890)+a.slice(0,10)+'…（以下省略）');
});

test('viewer routes requests through the real handler and posts the responses to the chosen room', async t=>{
  const code = await fs.readFile(path.resolve(__dirname,'..','viewer.js'),'utf8');
  let handler;
  const posted = [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'summon-board-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  vm.runInNewContext(code,{
    URL,console,process:{env:{AGENT_COMM_DATA_DIR:dir,ACM_DIST:path.resolve(__dirname,'fixture')}},__dirname:path.resolve(__dirname,'..'),
    require(name) {
      if (name==='http') return {createServer(fn){handler=fn;return {listen(){},on(){}};}};
      if (name.endsWith(path.join('features','rooms','index.js'))) return {RoomsAPI:class {
        roomExists(room){return room==='lounge';} isUserInRoom(){return true;}
      }};
      if (name.endsWith(path.join('features','messaging','index.js'))) return {MessagingAPI:class {
        sendMessage(m){posted.push(m);return {messageId:randomUUID()};}
      }};
      if (name==='./favorites.js') return {...require('../favorites'),Favorites:class {room(){return {messages:[]};}}};
      if (name.endsWith(path.join('summon','service.js'))) return {createSummon:opts=>createSummon({
        ...opts,tools:{codex:['c'],claude:['a'],muse:['m']},ask:async n=>n+' answer'
      })};
      return name.startsWith('./')?require('.'+name):require(name);
    }
  });
  const server = http.createServer(handler);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin = 'http://127.0.0.1:'+server.address().port;
  const endpoint = origin+'/api/summon';
  const data = JSON.stringify(request());
  assert.equal((await fetch(endpoint,{method:'POST',body:data})).status,403);
  const result = await fetch(endpoint,{method:'POST',headers:{origin,'Content-Type':'application/json','X-Board-Summon':'1'},body:data});
  assert.equal(result.status,202);
  const status = await fetch(endpoint+'?room=lounge');
  assert.equal(status.headers.get('cache-control'),'no-store');
  assert.deepEqual((await status.json()).states,{codex:'posted',claude:'posted',muse:'posted'});
  assert.equal(posted.length,4);
});

test('UI only dispatches from the explicit submit action, holds room and blocks double submit',async()=>{
  const html = await fs.readFile(path.resolve(__dirname,'..','index.html'),'utf8');
  assert.match(html,/質問と補足の内容が検索語に含まれ/);
  new vm.Script(html.split('<script>')[1].split('</script>')[0]);
  const logic = html.split('// ---- AI3社召集 ----')[1].split('// ---- ★の操作 ----')[0];
  const element = ()=>({style:{},value:'',disabled:false,append(){},focus(){},replaceChildren(...items){this.options=items;},
    add(item){this.options.push(item);},showModal(){this.open=true;},close(){this.open=false;}});
  const nodes = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(m=>[m[1],element()]));
  const requests = [], errors = [];
  let resolve;
  const submitted = new Promise(done=>{resolve=done;});
  const available = {codex:true,claude:true,muse:false};
  const ctx = {features:{summon:true},current:'lounge',listMode:false,focus:null,crypto:{randomUUID},document:{createElement:element},
    me:'yaoroz',isSystem:m=>m.agentName==='system',Option:class {constructor(label,value){this.value=value;}},
    view:{room:'lounge',messages:[{agentName:'yaoroz',message:'私の一言'},{agentName:'other',message:'別人'},
      {agentName:'yaoroz',message:'過去の召集',metadata:{summonId:'old'}}]},
    $:id=>nodes[id],setTimeout(){},clearTimeout(){},api:async()=>({available,busy:false,retryIn:0,rules:'【決まり】自然に'}),
    fetch:async (p,opts)=>{requests.push([p,JSON.parse(opts.body)]);return submitted;},
    loadRooms:async()=>{},loadMessages:async()=>{},fail:err=>errors.push(err)};
  vm.runInNewContext(logic,ctx);
  nodes.summonOpen.onclick();
  await tick();
  assert.equal(nodes.summonTargets.textContent,'Codex 呼び出し　Claude 呼び出し　Muse 数分で気づく見込み');
  const waits = vm.runInContext("[['muse','lounge'],['muse','test'],['codex','lounge'],['claude','test']].map(a=>summonWait(...a))",ctx);
  assert.deepEqual([...waits],['数分で気づく見込み','次の巡回で返事（3時間おき）','巡回待ち','巡回待ち']);
  assert.equal(nodes.summonRules.textContent,'【決まり】自然に');
  assert.equal(nodes.summonContext.value,'');
  assert.equal(nodes.summonSearch.checked,false);
  assert.deepEqual(nodes.summonRecent.options.map(o=>o.value),['','私の一言']);
  nodes.summonRecent.value='私の一言';
  nodes.summonRecent.onchange();
  assert.equal(nodes.summonContext.value,'私の一言');
  assert.equal(requests.length,0);
  nodes.summonTopic.value='議題';
  nodes.summonSearch.checked=true;
  const submit = ()=>nodes.summonForm.onsubmit({preventDefault(){}});
  const first=submit();
  await submit();
  assert.equal(requests.length,1);
  assert.equal(requests[0][0],'/api/summon');
  assert.equal(requests[0][1].room,'lounge');
  assert.equal(requests[0][1].topic,'議題');
  assert.equal(requests[0][1].context,'私の一言');
  assert.equal(requests[0][1].search,true);
  assert.equal(requests[0][1].rules,undefined);
  resolve({ok:true,json:async()=>({id:randomUUID(),states:{codex:'running',claude:'running',muse:'waiting'}})});
  await first;
  assert.deepEqual(errors,[]);
  assert.equal(nodes.summonDialog.open,false);
  assert.equal(nodes.summonContext.value,'');
  nodes.summonOpen.onclick();
  assert.equal(nodes.summonSearch.checked,false);
});
