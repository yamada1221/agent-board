'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {formatUsage,createUsageReader,readViewer}=require('./read-usage');
const now=Date.parse('2026-12-29T15:00:00Z');
const snap=(provider,age=0,reset=now+3600000)=>({provider,status:'ok',observedAt:new Date(now-age*1000).toISOString(),limits:[{id:'a',label:'A',usedPercent:23.5,resetsAt:new Date(reset).toISOString(),windowMinutes:300}],secret:'hidden'});
const identity={resolveName:r=>{if(r==='lounge')return 'muse';throw Error('not joined');}};
test('share all providers with fresh Muse and nullable unknowns',()=>{
  const r=formatUsage({providers:[snap('codex'),snap('muse',10800)]},now);
  assert.equal(r.providers[0].limits[0].remainingPercent,76.5);
  assert.deepEqual(r.providers[1],{provider:'claude',observedAt:null,ageSeconds:null,stale:null,staleAfterSeconds:300,status:'unavailable',limits:[]});
  assert.equal(r.providers[2].stale,false);
  assert.equal(r.providers[2].ageSeconds,10800);
  assert.equal(JSON.stringify(r).includes('hidden'),false);
});
test('expired quota never invents reset allowance, staleness is provider-specific',()=>{
  const r=formatUsage({providers:[snap('codex',301,now-1),snap('claude',301),snap('muse',11701)]},now);
  assert.equal(r.providers[0].limits[0].remainingPercent,null);
  assert.equal(r.providers[0].limits[0].expired,true);
  assert.equal(r.providers[0].limits[0].usedPercent,23.5);
  assert.ok(r.providers.every(p=>p.stale));
});
test('rejects nonparticipants and unexpected arguments before reading',async()=>{
  let reads=0;
  const get=createUsageReader({read:async()=>{reads++;return {providers:[]};},now:()=>now});
  for(const a of [null,{}, {roomName:'not-joined'}, {roomName:'../lounge'}, {roomName:'lounge',url:'foo'}])
    await assert.rejects(get(a,identity));
  assert.equal(reads,0);
  await get({roomName:'lounge'},identity);assert.equal(reads,1);
});
test('viewer unavailable: local Claude/Muse retain snapshots, Codex unknown',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'usage-read-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await fs.mkdir(path.join(dir,'usage'));
  for(const p of ['claude','muse']) await fs.writeFile(path.join(dir,'usage',p+'.json'),JSON.stringify(snap(p)));
  const get=createUsageReader({dataDir:dir,read:async()=>{throw Error('offline');},now:()=>now});
  const r=await get({roomName:'lounge'},identity);
  assert.equal(r.providers[0].status,'unavailable');
  assert.equal(r.providers[1].status,'ok');
  assert.equal(r.providers[2].status,'ok');
});
test('viewer reads fixed loopback only, no redirects',async()=>{
  let url,opts;
  const r=await readViewer({port:8787,fetchImpl:async(u,o)=>{url=u;opts=o;return {ok:true,json:async()=>({providers:[]})};}});
  assert.equal(url,'http://127.0.0.1:8787/api/usage');
  assert.equal(opts.redirect,'error');
  assert.deepEqual(r,{providers:[]});
  await assert.rejects(readViewer({port:'https://evil.example'}));
});
test('actual MCP wrapper registers read tool and routes only participant requests',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mcp-flags-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const {createSettings,defaults}=require('../features');
  const settings=createSettings(dir,dir,{});
  const vm=require('node:vm');
  const code=await fs.readFile(path.join(__dirname,'..','mcp-server.js'),'utf8');
  let reads=0;
  const schema=method=>({shape:{method:{value:method}}});
  const calls=new Map();
  const server={setRequestHandler(s,h){calls.set(s.shape.method.value,h);}};
  class ToolRegistry {
    constructor(){this.identity=identity;}
    async registerAll(s){
      s.setRequestHandler(schema('tools/list'),async()=>({tools:[{name:'original'}]}));
      s.setRequestHandler(schema('tools/call'),async()=>({original:true}));
    }
  }
  const m={exports:{}};
  const real=require('./read-usage');
  const customRequire=name=>{
    if (name.endsWith(path.join('server','ToolRegistry.js'))) return {ToolRegistry};
    if (name==='./features.js') return require('../features');
    if (name==='./favorites.js') return {Favorites:class{},sameName:(a,b)=>a===b};
    if (name==='./usage-dashboard/muse-usage.js') return require('./muse-usage');
    if (name==='./usage-dashboard/read-usage.js') return {...real,createUsageReader:()=>createUsageReader({now:()=>now,read:async()=>{reads++;return {providers:[snap('codex')]};}})};
    return require(name);
  };
  vm.runInNewContext(code+'\nmodule.exports.patchTools = patchTools;', {require:customRequire,module:m,process,console});
  m.exports.patchTools(dir);
  await new ToolRegistry().registerAll(server);
  const listed=await calls.get('tools/list')();
  assert.ok(listed.tools.some(x=>x.name==='agent_communication_get_usage'));
  for (const name of ['agent_communication_add_favorite','agent_communication_list_favorites']) {
    assert.match(listed.tools.find(x=>x.name===name).description,/1人1日10個までが目安（日本時間）.*別枠で各自20個まで/);
  }
  const invoke=(name,args)=>calls.get('tools/call')({params:{name,arguments:args}});
  await assert.rejects(invoke('agent_communication_get_usage',{roomName:'unknown'}));
  assert.equal(reads,0);
  const reply=await invoke('agent_communication_get_usage',{roomName:'lounge'});
  assert.equal(JSON.parse(reply.content[0].text).providers[0].limits[0].remainingPercent,76.5);
  assert.equal(reads,1);
  const save=flags=>assert.equal(settings.save({revision:settings.current.revision,flags}).status,200);
  save({...defaults,usage:false,history:false,favorites:false});
  assert.deepEqual(Array.from((await calls.get('tools/list')()).tools,t=>t.name),['original']);
  for (const tool of listed.tools.slice(1)) {
    await assert.rejects(invoke(tool.name,{roomName:'lounge'}),/オフ/);
  }
  assert.equal(reads,1);
  assert.equal((await invoke('original',{})).original,true);
  save({...defaults,favorites:false});
  const names=(await calls.get('tools/list')()).tools.map(t=>t.name);
  assert.ok(names.includes('agent_communication_get_usage'));
  assert.ok(!names.some(name=>name.includes('favorite')));
  await invoke('agent_communication_get_usage',{roomName:'lounge'});
  assert.equal(reads,2);
});
