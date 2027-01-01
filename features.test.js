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
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'board-settings-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('first run, basic only, individual options, restart and stale saves', t => {
  const dir = fixture(t);
  const open = () => createSettings(dir,dir,{});
  const store = open();
  const first = store.current;
  assert.deepEqual(first.flags,defaults);
  for (const flags of [{},null,{...defaults,other:true},{...defaults,usage:false},{...defaults,models:1}]) {
    assert.equal(store.save({flags,revision:first.revision}).status,400);
  }
  assert.deepEqual(fs.readdirSync(dir),[]);
  assert.equal(store.save({flags:basic,revision:first.revision}).status,200);
  assert.equal(store.save(first).status,409);
  assert.deepEqual(open().current.flags,basic);
  for (const key of Object.keys(defaults)) {
    const flags = {...basic,[key]:true};
    if (key === 'history') flags.usage = true;
    assert.equal(store.save({flags,revision:store.current.revision}).status,200);
    assert.deepEqual(open().current.flags,flags);
  }
  assert.deepEqual(fs.readdirSync(dir),['features.json']);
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
