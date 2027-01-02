'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {setImmediate: tick} = require('node:timers/promises');
const {createSettings, readSettings, defaults} = require('./features');

const basic = Object.fromEntries(Object.keys(defaults).map(k => [k,false]));
const calendarConfig = {enabled:true,url:'webcal://mock.icloud.com/fake-test-settings'};
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'board-settings-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('first run, basic only, individual options, restart and stale saves', t => {
  const dir = fixture(t);
  const open = () => createSettings(dir,dir,{});
  let store = open();
  const first = store.current;
  assert.deepEqual(first.flags,defaults);
  for (const flags of [{},null,{...defaults,other:true},{...defaults,usage:false},{...defaults,models:1}]) {
    assert.equal(store.save({flags,revision:first.revision}).status,400);
  }
  assert.deepEqual(fs.readdirSync(dir),[]);
  assert.equal(store.save({flags:basic,revision:first.revision}).status,200);
  assert.equal(store.save(first).status,409);
  assert.deepEqual(open().current.flags,basic);
  fs.writeFileSync(path.join(dir,'calendar.json'),JSON.stringify(calendarConfig));
  store = open();
  for (const key of Object.keys(defaults)) {
    const flags = {...basic,[key]:true};
    if (key === 'history') flags.usage = true;
    assert.equal(store.save({flags,revision:store.current.revision}).status,200);
    assert.deepEqual(open().current.flags,flags);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(),['calendar.json','features.json']);
});

test('missing flags use defaults without enabling history when usage is off', t => {
  const dir = fixture(t), file = path.join(dir,'features.json');
  fs.writeFileSync(file,JSON.stringify({images:false,usage:false}));
  const store = createSettings(dir,dir,{});
  assert.equal(store.current.warning,undefined);
  assert.deepEqual(store.current.flags,{...defaults,images:false,usage:false,history:false});
  assert.equal(store.save(store.current).status,200);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),store.current.flags);
});

test('new viewer and older MCP can share settings and older saves preserve new keys', t => {
  const dir = fixture(t), file = path.join(dir,'features.json');
  const old = createSettings(dir,dir,{});
  assert.equal(old.save({...old.current,flags:basic}).status,200);
  // Simulate a release adding one opt-in feature while the old process is still running.
  const source = fs.readFileSync(path.join(__dirname,'features.js'),'utf8');
  const m = {exports:{}};
  vm.runInNewContext(source.replace('Object.freeze({','Object.freeze({futureFeature:false,'),{module:m,require});
  const newer = m.exports.createSettings(dir,dir,{});
  assert.equal(newer.current.warning,undefined);
  assert.deepEqual({...newer.current.flags},{...basic,futureFeature:false});
  const flags = {...basic,models:true,favorites:true,usage:true,futureFeature:true};
  assert.equal(newer.save({...newer.current,flags}).status,200);
  const expected = {...basic,models:true,favorites:true,usage:true};
  assert.deepEqual(readSettings(dir).flags,expected);
  assert.equal(old.save(old.current).status,409);
  const reopened = createSettings(dir,dir,{});
  assert.deepEqual(reopened.current.flags,expected);
  assert.equal(reopened.save({...reopened.current,flags:{...expected,images:true}}).status,200);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{...flags,images:true});
  assert.equal(m.exports.readSettings(dir).flags.futureFeature,true);
});

test('calendar: keep standalone opt-in, respect old basic mode, locks and private settings', t => {
  const dir=fixture(t), prefs=path.join(dir,'features.json'), file=path.join(dir,'calendar.json');
  const open=(env={})=>createSettings(dir,dir,env);
  assert.ok(open().current.locked.calendar);
  fs.writeFileSync(file,JSON.stringify(calendarConfig));
  assert.equal(open().current.flags.calendar,true);
  const {calendar,...legacy}=basic;
  fs.writeFileSync(prefs,JSON.stringify(legacy));
  const store=open();
  assert.deepEqual(store.current.flags,basic);
  assert.equal(store.save({...store.current,flags:{...basic,calendar:true}}).status,200);
  assert.equal(open().current.flags.calendar,true);
  const disabled=open({BOARD_NO_CALENDAR:'1'});
  assert.equal(disabled.current.flags.calendar,false);
  assert.ok(disabled.current.locked.calendar);
  assert.equal(disabled.save(disabled.current).status,200);
  assert.equal(open().current.flags.calendar,true);
  assert.doesNotMatch(fs.readFileSync(prefs,'utf8'),/icloud|fake-test-settings|webcal/);
  for(const cfg of [{...calendarConfig,enabled:false},{enabled:true,url:''},
    {enabled:true,url:'https://outside.invalid/fake-test-settings'},null]) {
    fs.writeFileSync(file,cfg?JSON.stringify(cfg):'{bad fake-test-settings');
    const locked=open();
    assert.ok(locked.current.locked.calendar);
    assert.equal(locked.current.flags.calendar,false);
    assert.doesNotMatch(JSON.stringify(locked.current),/icloud|fake-test-settings|webcal/);
    assert.equal(locked.save({...locked.current,flags:{...basic,calendar:true}}).state.flags.calendar,false);
  }
});

test('unknown values are opaque and the latest on-disk value survives a save', t => {
  const dir = fixture(t), file = path.join(dir,'features.json');
  fs.writeFileSync(file,JSON.stringify({...defaults,future:{version:1}}));
  const store = createSettings(dir,dir,{});
  assert.deepEqual(store.current.flags,defaults);
  assert.ok(!JSON.stringify(store.current).includes('future'));
  fs.writeFileSync(file,JSON.stringify({...defaults,future:{version:2}}));
  assert.equal(store.save({...store.current,flags:basic}).status,200);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{...basic,future:{version:2}});
});

test('invalid file shapes, non-boolean flags and inconsistent history remain protected', t => {
  const dir = fixture(t), file = path.join(dir,'features.json');
  for (const bad of [null,[],1,'yes',{images:null},{usage:'false'},{usage:false,history:true}]) {
    fs.writeFileSync(file,JSON.stringify(bad));
    const store = createSettings(dir,dir,{});
    assert.ok(store.current.warning);
    assert.deepEqual(store.current.flags,basic);
    assert.equal(store.save(store.current).status,409);
    assert.equal(fs.readFileSync(file,'utf8'),JSON.stringify(bad));
  }
});

test('malformed settings disable extras without replacing the original', t => {
  const dir = fixture(t), file = path.join(dir,'features.json');
  const previous = createSettings(dir,dir,{});
  fs.writeFileSync(file,'{');
  const store = createSettings(dir,dir,{});
  assert.ok(store.current.warning);
  assert.deepEqual(store.current.flags,basic);
  for (const s of [previous,store]) assert.equal(s.save(s.current).status,409);
  assert.equal(fs.readFileSync(file,'utf8'),'{');
});

test('startup overrides take precedence without overwriting preferences', t => {
  const dir = fixture(t);
  const store = createSettings(dir,dir,{BOARD_NO_BLUESKY:'1',BOARD_NO_USAGE_POLL:'1'});
  assert.equal(store.current.noPoll,true);
  assert.equal(store.current.flags.bluesky,false);
  assert.ok(store.current.locked.bluesky);
  assert.equal(store.save(store.current).status,200);
  assert.equal(readSettings(dir).flags.bluesky,true);
  assert.equal(store.save({revision:store.current.revision,flags:basic,clearLocked:true}).status,200);
  assert.deepEqual(createSettings(dir,dir,{}).current.flags,basic);
  fs.writeFileSync(path.join(dir,'bluesky.json'),'{"enabled":false}');
  assert.equal(createSettings(dir,dir,{}).current.flags.bluesky,false);
});

test('MCP checks model stamping on each send and preserves supplied metadata', async t => {
  const dir = fixture(t);
  const room = path.join(dir,'rooms','test');
  fs.mkdirSync(room,{recursive:true});
  fs.writeFileSync(path.join(room,'presence.json'),JSON.stringify({users:{bot:{profile:{description:'Model A'}}}}));
  class MessageService { sendMessage(params) { return params; } }
  const m = {exports:{}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'mcp-server.js'),'utf8'),{
    module:m, process, require:name => name.endsWith('MessageService.js') ? {MessageService} : require(name)
  });
  m.exports.applyPatch(dir);
  const service = new MessageService(), store = createSettings(dir,dir,{});
  const message = {roomName:'test',agentName:'bot'};
  assert.equal((await service.sendMessage(message)).metadata.model,'Model A');
  store.save({revision:store.current.revision,flags:basic});
  assert.equal(await service.sendMessage(message),message);
  const labelled = {...message,metadata:{model:'explicit'}};
  assert.equal(await service.sendMessage(labelled),labelled);
});

test('Bluesky pauses, ignores an in-flight result and resumes with one timer and no image downloads', async t => {
  const dir = fixture(t), timers = new Set(), posts = [];
  const m = {exports:{}};
  let reads = 0, downloads = 0, resolve;
  const feed = {feed:[{post:{uri:'at://test/1',author:{handle:'test'},record:{text:'hello'},
    embed:{$type:'app.bsky.embed.images#view',images:[{fullsize:'https://example.org/test.png'}]}}}]};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'bluesky.js'),'utf8'),{
    require, module:m, setInterval(fn) {timers.add(fn);return fn;}, clearInterval(fn) { timers.delete(fn); },
    async fetch(url) {
      if (!url.includes('getAuthorFeed')) { downloads++; throw Error('unexpected download'); }
      reads++;
      if (reads === 1) await new Promise(done => {resolve = done;});
      return {ok:true,json:async () => feed};
    }
  });
  const service = {storage:{dataDir:dir,saveMessage:async (_,msg)=>posts.push(msg)},cache:{clear(){}}};
  const b = m.exports.startBluesky({boardDir:dir,rooms:{roomExists:()=>true,isUserInRoom:()=>true},
    messaging:{messageService:service},log(){},imagesEnabled:()=>false});
  await tick();
  b.setEnabled(false);
  resolve(); await tick();
  await b.check();
  assert.equal(timers.size,0);
  assert.equal(reads,1);
  assert.equal(posts.length,0);
  b.setEnabled(true); b.setEnabled(true);
  await tick();
  assert.equal(timers.size,1);
  assert.equal(posts.length,1);
  assert.equal(downloads,0);
  b.setEnabled(false); b.setEnabled(true);
  await tick();
  assert.equal(reads,3);
  assert.equal(posts.length,1);
});

test('automatic replies keep their origin and show the recorded model only when enabled', () => {
  const html = fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
  const code = html.slice(html.indexOf('function modelLabel('),html.indexOf('function render('));
  const ctx = {features:{models:true},me:'owner'};
  vm.runInNewContext(code,ctx);
  const label = metadata => ctx.modelLabel({agentName:'bot',metadata},{bot:'profile'});
  const reply = {summonId:'one',replyTo:'two'};
  assert.equal(label(reply),'召集・自動回答');
  assert.equal(label({...reply,model:'召集・自動回答'}),'召集・自動回答');
  assert.equal(label({...reply,model:'Model A'}),'召集・自動回答 · Model A');
  assert.equal(label({}),'profile');
  assert.equal(label({modelSource:'none'}),'');
  assert.equal(label({model:'Claude',modelSource:'self'}),'Claude');
  assert.equal(label({model:'Muse',modelSource:'self'}),'Muse');
  assert.equal(label({model:'A',modelSource:'codex',reasoning_effort:'high'}),'A / high（自動取得）');
  assert.equal(label({model:'B',modelSource:'codex'}),'B（自動取得）');
  ctx.features.models = false;
  assert.equal(label({...reply,model:'Model A'}),'召集・自動回答');
  assert.equal(label({model:'Model B'}),'');
});

test('viewer presets, cancel, dependencies, draft text and settings from another tab', async () => {
  const html = fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
  const logic = html.split('// ---- 機能設定 ----')[1].split('// ---- ルーム一覧 ----')[0];
  const elements = {}, rows = [];
  const $ = id => elements[id] ??= {parentElement:{},close(){this.open=false;},showModal(){this.open=true;}};
  const controls = () => Object.fromEntries(rows.map(r=>[r.input.name,r.input]));
  Object.defineProperty($('featureForm'),'elements',{get:controls});
  Object.defineProperty($('featureRows'),'textContent',{set(){rows.length=0;}});
  $('featureRows').append = r => rows.push(r);
  $('featureRows').querySelectorAll = () => Object.values(controls());
  const document = {createElement:()=>({input:{},button:{setAttribute(){}},b:{},small:{},querySelector(q){return this[q];}})};
  const state = {flags:{...defaults,bluesky:false},revision:'first',locked:{bluesky:'disabled'}};
  let submitted;
  const ctx = {$,document,clearTimeout, imageView:$('imageView'),attachments:[],current:null,listMode:false,
    summonTimer:null,summonSerial:0,lastSig:'',favSig:'',focus:null,pick:null,expanded:false,
    loadRooms:async()=>{},fail:assert.fail,fetch:async (_,opt)=>{
      submitted = JSON.parse(opt.body);
      return {ok:true,json:async()=>({...state,flags:submitted.flags,revision:'second'})};
    }};
  vm.runInNewContext(logic,ctx);
  ctx.applySettings(state);
  $('text').value = 'draft';
  $('featuresOpen').onclick();
  $('basicOnly').onclick();
  assert.ok(Object.values(controls()).every(c=>!c.checked));
  $('featureCancel').onclick();
  assert.equal($('attach').hidden,false);
  $('featuresOpen').onclick();
  const box = controls();
  $('enableAll').onclick();
  assert.equal(box.bluesky.checked,false);
  assert.equal(box.calendar.checked,true);
  rows.find(r=>r.input.name==='calendar').button.onclick();
  assert.deepEqual(Object.keys(box).filter(k=>box[k].checked),['calendar']);
  rows.find(r=>r.input.name==='history').button.onclick();
  assert.deepEqual(Object.keys(box).filter(k=>box[k].checked),['usage','history']);
  box.usage.checked=false; box.usage.onchange();
  assert.equal(box.history.checked,false);
  box.history.checked=true; box.history.onchange();
  assert.equal(box.usage.checked,true);
  rows.find(r=>r.input.name==='images').button.onclick();
  await $('featureForm').onsubmit({preventDefault(){}});
  assert.deepEqual(submitted,{flags:{...basic,images:true},revision:'first',clearLocked:true});
  assert.equal($('usageopen').hidden,true);
  assert.equal($('attach').hidden,false);
  ctx.applySettings({...state,flags:basic,revision:'third'});
  assert.equal($('attach').hidden,true);
  assert.equal($('featuresOpen').disabled,false);
  assert.equal($('text').value,'draft');
});

test('MCP isolates turn labels across concurrent sends and keeps only validated fields', async t => {
  const dir = fixture(t);
  const room = path.join(dir,'rooms','test');
  fs.mkdirSync(room,{recursive:true});
  fs.writeFileSync(path.join(room,'presence.json'),JSON.stringify({users:{
    claude:{profile:{metadata:{modelName:'Claude'}}}, muse:{profile:{description:'Muse'}}
  }}));
  class MessageService { sendMessage(params) { return params.metadata; } }
  class ToolRegistry {
    identity = {resolveName:()=> 'bot'};
    registerAll(server) {
      server.setRequestHandler({shape:{method:{value:'tools/call'}}},async request=>{
        await tick();
        return new MessageService().sendMessage(request.params.arguments);
      });
    }
  }
  const m = {exports:{}};
  const code = fs.readFileSync(path.join(__dirname,'mcp-server.js'),'utf8');
  vm.runInNewContext(code+'\nmodule.exports.patchTools = patchTools;',{
    module:m, process, require:name => name.endsWith('MessageService.js') ? {MessageService}
      : name.endsWith('ToolRegistry.js') ? {ToolRegistry} : require(name)
  });
  m.exports.applyPatch(dir);
  m.exports.patchTools(dir);
  let call;
  await new ToolRegistry().registerAll({setRequestHandler(schema,fn){call=fn;}});
  const send = (turn,agentName='bot',metadata={}) => call({params:{
    name:'agent_communication_send_message',arguments:{roomName:'test',agentName,metadata}
  }},{_meta:{'x-codex-turn-metadata':turn}});
  const [a,b] = await Promise.all([
    send({model:'A',reasoning_effort:'high',cwd:'private'},'bot',{model:'old',tag:1}),
    send(JSON.stringify({model:'B',reasoning_effort:'low'}))
  ]);
  assert.deepEqual({...a},{model:'A',reasoning_effort:'high',modelSource:'codex',tag:1});
  assert.deepEqual({...b},{model:'B',reasoning_effort:'low',modelSource:'codex'});
  for (const turn of [undefined,'{',{model:3},{model:' '},{model:'x'.repeat(101)}]) {
    assert.deepEqual({...await send(turn,'claude')},{model:'Claude',modelSource:'self'});
  }
  assert.equal((await send(null,'muse')).model,'Muse');
  assert.deepEqual({...await send(null,'bot',{modelSource:'codex',reasoning_effort:'low'})},{modelSource:'none'});
  for (const effort of [null,42,'x'.repeat(33)]) {
    assert.deepEqual({...await send({model:'C',reasoning_effort:effort})},{model:'C',modelSource:'codex'});
  }
  assert.equal(a.model,'A');
});
