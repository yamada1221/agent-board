'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {createRequire} = require('node:module');

async function setup(t, owner) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'board-owner-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const original = [], handlers = new Map(), names = new Map();
  const server = {setRequestHandler(schema,fn){handlers.set(schema.shape.method.value,fn);}};
  class ToolRegistry {
    identity = {resolveName(room) {
      if (!names.has(room)) throw Error('not joined');
      return names.get(room);
    }};
    async registerAll(s) {
      s.setRequestHandler({shape:{method:{value:'tools/call'}}},async request=>{
        original.push(request.params.name);
        return 'ok';
      });
    }
  }
  const file = path.join(__dirname,'../mcp-server.js');
  const local = createRequire(file);
  const mod = {exports:{}};
  vm.runInNewContext(fs.readFileSync(file,'utf8')+'\nmodule.exports.patchTools = patchTools;',{
    module:mod, process:{env:{BOARD_NAME:owner}}, require(name) {
      if (name.endsWith('ToolRegistry.js')) return {ToolRegistry};
      if (name==='./favorites.js') return {...local(name),Favorites:class {}};
      return local(name);
    }
  });
  mod.exports.patchTools(dir);
  await new ToolRegistry().registerAll(server);
  const call = (name,args) => handlers.get('tools/call')({params:{
    name:'agent_communication_'+name,arguments:{roomName:'readme',...args}
  }});
  return {call,names,original};
}

for (const configured of [undefined,'MyOwner']) {
  test('reserve owner for the viewer, including existing room identities: '+(configured || 'default'),async t=>{
    const {call,names,original}=await setup(t,configured);
    const owner=configured || 'yaoroz';
    for (const agentName of [owner,owner.toUpperCase(),owner.toLowerCase()]) {
      await assert.rejects(call('enter_room',{agentName}),{code:-32602});
      names.set('readme',agentName);
      await assert.rejects(call('send_message',{message:'test'}),{code:-32602});
      await assert.rejects(call('send_message',{agentName:'bot',message:'test'}),{code:-32602});
    }
    names.set('lounge','bot');
    await assert.rejects(call('send_message',{roomName:'lounge',agentName:owner,message:'test'}),{code:-32602});
    assert.deepEqual(original,[]);
    assert.equal(await call('enter_room',{agentName:'bot'}),'ok');
    assert.equal(await call('send_message',{roomName:'lounge',message:'test'}),'ok');
    assert.equal(await call('get_messages',{}),'ok');
  });
}
