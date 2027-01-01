'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createRoomImages, imageType} = require('./room-images');
const {sendImages} = require('./image-post');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFgAI/ScL8WQAAAABJRU5ErkJggg==','base64');

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'board-images-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dataDir = path.join(root,'data'), boardDir = path.join(root,'agent-board');
  return {root,dataDir,boardDir,store:createRoomImages({dataDir,boardDir})};
}

test('lounge images are grouped by JST month, unique and readable from text or metadata',async t=>{
  const {store,dataDir} = await setup(t);
  const save = () => store.save('lounge',png,new Date('2026-12-31T15:00:00Z'));
  const [a,b] = await Promise.all([save(),save()]);
  assert.notEqual(a.path,b.path);
  assert.equal(path.dirname(a.path),path.join(dataDir,'rooms','lounge','images','2027-01'));
  const body = '本文\n画像: '+a.path.replaceAll('/','\\')+'\n画像：'+b.local;
  const msg = store.present('lounge',{message:body,metadata:{images:[a]}});
  assert.equal(msg.message,body);
  assert.equal(msg.displayText,'本文');
  assert.equal(msg.previews.length,2);
  for (const i of msg.previews) {
    assert.match(i.url,/^\/room-images\/lounge\/2027-01\//);
    assert.deepEqual(await store.read(i.url),{bytes:png,type:'image/png'});
  }
  assert.equal(store.present('handoff',{message:a.path}).previews.length,0);
});

test('legacy Bluesky metadata, room subdirectories, Japanese filenames and Markdown',async t=>{
  const {store,boardDir} = await setup(t);
  const dir = path.join(boardDir,'images');
  await fs.mkdir(path.join(dir,'lounge'),{recursive:true});
  const file = path.join(dir,'post-1.png');
  await fs.writeFile(file,png);
  await fs.writeFile(path.join(dir,'lounge','画面 1.PNG'),png);
  const b = store.present('bluesky',{message:'画像: '+file,metadata:{source:'bluesky',images:[{local:'post-1.png',path:file,alt:'test'}]}});
  assert.equal(b.previews.length,1);
  assert.equal(b.previews[0].url,'/images/post-1.png');
  const room = store.present('lounge',{message:'![画面](images/lounge/画面 1.PNG)\n画像: images/post-1.png'});
  assert.equal(room.previews.length,2);
  for (const i of room.previews) assert.deepEqual((await store.read(i.url)).bytes,png);
});
test('unrecognized image lines remain visible, remote images require a click',async t=>{
  const {store} = await setup(t);
  const invalid = '画像: C:\\private\\doc.png\n画像: file:///secret.webp\n画像: ../out.png\n画像: これは説明文';
  const m = store.present('lounge',{message:invalid+'\n画像: https://example.org/demo.png'});
  assert.equal(m.displayText,invalid+'\n画像: https://example.org/demo.png');
  assert.equal(m.previews.length,1);
  assert.equal(m.previews[0].external,true);
  assert.equal(store.present('lounge',{message:'![x](javascript:alert)'}).previews.length,0);
});

test('images off hides attachment markers but leaves the original message and ordinary text intact', async t=>{
  const {store} = await setup(t);
  const file = 'C:\\old-board\\images\\photo.png';
  const caption = '本文\n画像: これは説明文\n画像: https://example.org/demo.png';
  const message = caption+'\n画像: '+file+'\n画像：2026-12/example.png';
  const view = store.present('lounge',{message,metadata:{images:[{path:file}]}},false);
  assert.equal(view.message,message);
  assert.equal(view.displayText,caption);
  assert.equal(view.previews,undefined);
  assert.equal(store.present('lounge',{message:'画像: 2026-12/example.png'},false).displayText,'[画像あり]');
});

test('no arbitrary filesystem reads, fake image files or symlink escapes',async t=>{
  const {store,dataDir,root} = await setup(t);
  const dir = path.join(dataDir,'rooms','lounge','images');
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,'fake.png'),'<html>not a png</html>');
  await fs.writeFile(path.join(root,'test.png'),png);
  for (const p of ['fake.png','../../../../test.png','%2e%2e%2ftest.png','%5Ctest.png','2026-13/test.png','%','a.svg']) {
    assert.equal(await store.read('/room-images/lounge/'+p),null);
  }
  await fs.symlink(root,path.join(dir,'2027-01'),'junction');
  assert.equal(await store.read('/room-images/lounge/2027-01/test.png'),null);
  await assert.rejects(store.save('lounge',png,new Date('2027-01-04')));
  await assert.rejects(store.save('../room',png));
  assert.equal(imageType(Buffer.from('<svg>arbitrary</svg>')),null);
});

test('only remove newly staged attachments when sending fails',async t=>{
  const {store} = await setup(t);
  const old = await store.save('lounge',png);
  let saved;
  await assert.rejects(sendImages({room:'lounge',message:'テスト',images:[png,png]},store,async fields=>{
    saved = fields.metadata.images;
    throw Error('send failed');
  }),/send failed/);
  for (const img of saved) await assert.rejects(fs.stat(img.path),{code:'ENOENT'});
  assert.deepEqual(await fs.readFile(old.path),png);
});

test('real HTTP upload, room timeline, favorites, protected image response and text-only compatibility',async t=>{
  const http = require('node:http'),vm = require('node:vm');
  const {dataDir} = await setup(t);
  const messages = [];
  let handler;
  const pkg = path.resolve(__dirname,'test-pkg');
  const code = await fs.readFile(path.resolve(__dirname,'../viewer.js'),'utf8');
  vm.runInNewContext(code,{
    URL,process:{env:{ACM_DIST:pkg,AGENT_COMM_DATA_DIR:dataDir}},console,__dirname:path.resolve(__dirname,'..'),
    require(name) {
      if (name==='http') return {createServer(fn){handler=fn;return {listen(){},on(){}};}};
      if (name===path.join(pkg,'features','rooms','index.js')) return {RoomsAPI:class {isUserInRoom(){return true;}}};
      if (name===path.join(pkg,'features','messaging','index.js')) return {MessagingAPI:class {
        sendMessage(fields){messages.push({...fields,id:'id'+messages.length});return {success:true};}
      }};
      if (name==='./favorites.js') return {...require('../favorites'),Favorites:class {
        room(){return {messages,index:new Map(messages.map((m,i)=>[m.id,i]))};}
        groups(){return [{room:'lounge',start:0,end:0}];}
        excerpt(){return {total:1,posts:messages.slice(0,1)};}
      }};
      return name.startsWith('./') ? require('.'+name) : require(name);
    }
  });
  const server = http.createServer(handler);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base = 'http://127.0.0.1:'+server.address().port;
  const post = (images,origin=base) => {
    const body = new FormData();
    body.set('room','lounge');body.set('message','');
    for (const img of images) body.append('images',new Blob([img],{type:'image/png'}),'test.png');
    return fetch(base+'/api/post',{method:'POST',body,headers:{origin,'x-board-images':'1'}});
  };
  assert.equal((await post([png],'https://example.org')).status,403);
  assert.equal((await post([png,png,png,png,png])).status,400);
  assert.equal((await post(['invalid'])).status,400);
  assert.equal(messages.length,0);
  assert.equal((await post([png])).status,200);
  assert.match(messages[0].message,/^画像: /);
  const text = await fetch(base+'/api/post',{method:'POST',body:JSON.stringify({room:'lounge',message:'通常投稿'})});
  assert.equal(text.status,200);
  assert.equal(messages[1].agentName,'yaoroz');
  for (const endpoint of ['/api/messages?room=lounge','/api/favorites']) {
    assert.equal((await fetch(base+endpoint,{headers:{origin:'https://example.org'}})).status,403);
  }
  const view = await (await fetch(base+'/api/messages?room=lounge')).json();
  assert.equal(view.messages[1].message,'通常投稿');
  assert.equal(view.messages[0].previews.length,1);
  const image = view.messages[0].previews[0].url;
  const fav = await (await fetch(base+'/api/favorites')).json();
  assert.equal(fav.groups[0].posts[0].previews[0].url,image);
  assert.equal((await fetch(base+image,{headers:{origin:'https://example.org'}})).status,403);
  const res = await fetch(base+image);
  assert.equal(res.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),png);

  // Basic mode keeps text posting and existing messages. Re-enabling only images restores previews.
  async function select(images, favorites = false) {
    const endpoint = base+'/api/features';
    const {revision,flags} = await (await fetch(endpoint)).json();
    for (const key of Object.keys(flags)) flags[key] = key==='images' && images;
    flags.favorites = favorites;
    const saved = await fetch(endpoint,{method:'POST',headers:{origin:base,'Content-Type':'application/json','X-Board-Settings':'1'},
      body:JSON.stringify({flags,revision})});
    assert.equal(saved.status,200);
  }
  await select(false);
  assert.equal((await post([png])).status,403);
  assert.equal((await fetch(base+image)).status,403);
  assert.equal((await fetch(base+'/api/post',{method:'POST',body:JSON.stringify({room:'lounge',message:'basic'})})).status,200);
  const basic = await (await fetch(base+'/api/messages?room=lounge')).json();
  assert.deepEqual(basic.groups,[]);
  assert.deepEqual(basic.profiles,{});
  assert.equal(basic.messages[0].previews,undefined);
  assert.equal(basic.messages[0].displayText,'[画像あり]');
  assert.equal(basic.messages[2].message,'basic');
  await select(false,true);
  const hidden = await (await fetch(base+'/api/favorites')).json();
  assert.equal(hidden.groups[0].posts[0].displayText,'[画像あり]');
  assert.equal(hidden.groups[0].posts[0].previews,undefined);
  await select(true);
  const restored = await (await fetch(base+'/api/messages?room=lounge')).json();
  assert.equal(restored.messages[0].previews[0].url,image);
  assert.equal((await fetch(base+image)).status,200);
  assert.equal((await fetch(base+'/api/favorites')).status,403);
});

test('Bluesky imports use the scheduled reader directory and retries reuse only identical files',async t=>{
  const {store,boardDir} = await setup(t);
  const uri = 'at://did:example/app.bsky.feed.post/post123';
  const a = await store.saveBluesky(uri,1,png);
  assert.equal(a.path,path.join(boardDir,'images','post123-1.png'));
  assert.deepEqual(await store.saveBluesky(uri,1,png),a);
  await assert.rejects(store.saveBluesky(uri,1,Buffer.concat([png,png])),{code:'EEXIST'});
  assert.deepEqual(await fs.readFile(a.path),png);
  assert.deepEqual(await fs.readdir(path.dirname(a.path)),[a.local]);
  const preview = store.present('bluesky',{metadata:{source:'bluesky',images:[a]}});
  assert.equal(preview.previews[0].url,'/images/post123-1.png');
  await fs.rename(a.path,path.join(boardDir,'images','real.jpg'));
  assert.deepEqual(await store.read('/images/real.jpg'),{type:'image/png',bytes:png});
});

test('ordinary paths remain visible and inline code does not create a preview',async t=>{
  const {store} = await setup(t);
  const message = 'images/logo.png\nコード `images/icon-128.png`\nhttps://example.org/logo.png';
  const view = store.present('lounge',{message});
  assert.equal(view.displayText,message);
  assert.deepEqual(view.previews.map(p=>p.url),['/images/logo.png','https://example.org/logo.png']);
});

test('Bluesky video thumbnails only load automatically with trusted destinations',async t=>{
  const {store} = await setup(t);
  const thumb = 'https://video.bsky.app/feed/thumb.jpg';
  const view = (source,full) => store.present('bluesky',{metadata:{source,images:[{thumb,full}]}}).previews[0];
  assert.equal(view('bluesky',thumb).external,false);
  assert.equal(view('other',thumb).external,true);
  assert.equal(view('bluesky','https://example.org/image.jpg').external,true);
});

test('failed writes clean up partial files before returning',async t=>{
  const {store,boardDir} = await setup(t);
  const open = fs.open;
  t.mock.method(fs,'open',async (...args)=>{
    const handle = await open(...args);
    return {close:()=>handle.close(),async writeFile(bytes) {
      await handle.writeFile(bytes.subarray(0,5));
      throw Error('disk full');
    }};
  });
  await assert.rejects(store.saveBluesky('at://example/partial',1,png),/disk full/);
  assert.deepEqual(await fs.readdir(path.join(boardDir,'images')),[]);
});
