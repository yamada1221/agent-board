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
const {createSummon} = require('./service');
const {commands,answer} = require('./runner');

const url = new URL('http://localhost:8787/api/summon?room=lounge');
const headers = {host:url.host,origin:url.origin,'sec-fetch-site':'same-origin','content-type':'application/json','x-board-summon':'1'};
const request = () => ({room:'lounge',id:randomUUID(),topic:'改善案を一つずつ'});
function fake(overrides={}) {
  const messages = [], calls = [];
  const service = createSummon({
    rooms:{roomExists:async room=>room==='lounge',isUserInRoom:async()=>true},
    messaging:{sendMessage:async m=>{const id=randomUUID(); messages.push({id,...m});return {messageId:id};}},
    owner:'owner',readRoom:()=>({messages}),tools:{codex:['c'],claude:['a'],muse:['m']},
    ask:async(name,cmd,topic)=>{calls.push({name,topic});return '意見 '+name+' @codex';},...overrides
  });
  const post = (data,h={})=>service({method:'POST',headers:{...headers,...h}},url,async()=>data);
  const get = ()=>service({method:'GET',headers},url);
  return {post,get,calls,messages};
}

test('only a local explicit action can start a summon',async()=>{
  const {post,get,calls,messages} = fake();
  for(const h of [{origin:undefined},{origin:'https://other.invalid'},{host:'outside.invalid',origin:'http://outside.invalid'},
    {'sec-fetch-site':'cross-site'},{'x-board-summon':''},{'content-type':'text/plain'}]) {
    assert.equal((await post(request(),h)).status,403);
  }
  for (const input of [{room:'../foo'},{id:'x'},{topic:' '},{topic:'a'.repeat(701)}]) {
    assert.equal((await post({...request(),...input})).status,400);
  }
  assert.equal((await post({...request(),room:'absent'})).status,404);
  assert.deepEqual((await get()).body.available,{codex:true,claude:true,muse:true});
  assert.equal(messages.length+calls.length,0);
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
    if (!topic.includes('テスト & $()') || a.some(s=>s.includes('テスト'))) process.exit(2);
    if (a.includes('exec') && a.includes('read-only') && a.includes('--ephemeral')) {
      fs.writeFileSync('reply.txt','codex'); console.log('ignore diagnostics');
    } else if (a.includes('-p') && a.includes('--strict-mcp-config') && a[a.indexOf('--tools')+1]==='') {
      console.log(JSON.stringify({type:'result',subtype:'success',result:'claude'}));
    } else if(a.includes('send-user-msg') && a.includes('--session-id') && a.includes('--wait') && a.at(-1)==='-') {
      console.log('muse');
    } else process.exit(3);
  `);
  for(const name of ['codex','claude','muse']) {
    assert.equal(await answer(name,[process.execPath,mock],'テスト & $()'),name);
  }
  let cwd;
  await assert.rejects(answer('claude',['fake'],'test',async (cmd,args,opts)=>{
    cwd=opts.cwd;assert.equal(opts.shell,false);
    return JSON.stringify({type:'result',is_error:true,result:'private'});
  }),/failed/);
  await assert.rejects(fs.stat(cwd),{code:'ENOENT'});
  await assert.rejects(answer('muse',['fake'],'test',async()=>''),/empty/);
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
      if (name==='./favorites.js') return {...require('../favorites'),Favorites:class {}};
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
  new vm.Script(html.split('<script>')[1].split('</script>')[0]);
  const logic = html.split('// ---- AI3社召集 ----')[1].split('// ---- ★の操作 ----')[0];
  const element = ()=>({style:{},value:'',disabled:false,append(){},showModal(){this.open=true;},close(){this.open=false;}});
  const nodes = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(m=>[m[1],element()]));
  const requests = [], errors = [];
  let resolve;
  const submitted = new Promise(done=>{resolve=done;});
  const available = {codex:true,claude:true,muse:false};
  const ctx = {features:{summon:true},current:'lounge',listMode:false,focus:null,crypto:{randomUUID},document:{createElement:element},
    $:id=>nodes[id],setTimeout(){},clearTimeout(){},api:async()=>({available,busy:false,retryIn:0}),
    fetch:async (p,opts)=>{requests.push([p,JSON.parse(opts.body)]);return submitted;},
    loadRooms:async()=>{},loadMessages:async()=>{},fail:err=>errors.push(err)};
  vm.runInNewContext(logic,ctx);
  nodes.summonOpen.onclick();
  await tick();
  assert.match(nodes.summonTargets.textContent,/Muse 巡回待ち/);
  assert.equal(requests.length,0);
  nodes.summonTopic.value='議題';
  const submit = ()=>nodes.summonForm.onsubmit({preventDefault(){}});
  const first=submit();
  await submit();
  assert.equal(requests.length,1);
  assert.equal(requests[0][0],'/api/summon');
  assert.equal(requests[0][1].room,'lounge');
  assert.equal(requests[0][1].topic,'議題');
  resolve({ok:true,json:async()=>({id:randomUUID(),states:{codex:'running',claude:'running',muse:'waiting'}})});
  await first;
  assert.deepEqual(errors,[]);
  assert.equal(nodes.summonDialog.open,false);
});
