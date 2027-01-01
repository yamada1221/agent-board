'use strict';
process.env.TZ = 'Asia/Tokyo';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const vm=require('node:vm');
const {download,schedule,destination}=require('./feed');
const {startCalendar,collect}=require('./index');
const now=Date.parse('2026-12-31T15:00:00Z');
const key='fictional-test-identifier';
const url='webcal://mock.icloud.com/'+key;
const settings={enabled:true,url};
const ics=(...events)=>['BEGIN:VCALENDAR','VERSION:2.0',...events,'END:VCALENDAR'].join('\r\n');
const event=(uid,fields)=>['BEGIN:VEVENT','UID:'+uid,...fields,'END:VEVENT'].join('\r\n');
const one=title=>event('single',['DTSTART:20270101T030000Z','SUMMARY:'+title]);
const read=(...events)=>schedule({text:ics(...events),urls:[destination(url)]},now,5);

test('JST, exclusive end, overlapping events, IANA, UTC, floating time, cancelled, bounds',()=>{
  const result=read(
    event('past',['DTSTART;VALUE=DATE:20261231','DTEND;VALUE=DATE:20270101','SUMMARY:out']),
    event('all',['DTSTART;VALUE=DATE:20270101','SUMMARY:元日']),
    event('span',['DTSTART;VALUE=DATE:20261230','DTEND;VALUE=DATE:20270103','SUMMARY:休み']),
    event('utc',['DTSTART:20261231T145900Z','DTEND:20261231T150100Z','SUMMARY:年越し']),
    event('tz',['DTSTART;TZID=America/New_York:20261231T220000','DURATION:PT1H','SUMMARY:中継']),
    event('local',['DTSTART:20270105T235900','SUMMARY:終わり']),
    event('after',['DTSTART:20270105T150000Z','SUMMARY:out']),
    event('cancel',['DTSTART:20270101T010000Z','STATUS:CANCELLED','SUMMARY:out']));
  assert.equal(result.period,'2027-01-01 〜 2027-01-05');
  assert.equal(result.fetched,'2027-01-01 00:00');
  assert.equal(result.body,[
    '2026-12-30 〜 2027-01-02 終日　休み',
    '2026-12-31 23:59 〜 2027-01-01 00:01　年越し',
    '2027-01-01 終日　元日',
    '2027-01-01 12:00 〜 13:00　中継',
    '2027-01-05 23:59　終わり'
  ].join('\n'));
});

test('RRULE including UNTIL, EXDATE, rescheduled and cancelled instances',()=>{
  const series=event('r',['DTSTART;TZID=Asia/Tokyo:20270101T090000','DTEND;TZID=Asia/Tokyo:20270101T093000',
    'RRULE:FREQ=DAILY;UNTIL=20270105T000000Z','EXDATE;TZID=Asia/Tokyo:20270102T090000','SUMMARY:朝']);
  const changed=event('r',['RECURRENCE-ID:20270103T000000Z','DTSTART:20270103T020000Z','DTEND:20270103T030000Z','SUMMARY:変更']);
  const cancelled=event('r',['RECURRENCE-ID:20270104T000000Z','DTSTART:20270104T000000Z','STATUS:CANCELLED']);
  const result=schedule({text:ics(series,changed,cancelled)},now,8);
  assert.equal(result.body,['2027-01-01 09:00 〜 09:30　朝','2027-01-03 11:00 〜 12:00　変更','2027-01-05 09:00 〜 09:30　朝'].join('\n'));
  assert.equal(read(event('days',['DTSTART;VALUE=DATE:20270101','RRULE:FREQ=DAILY;COUNT=3',
    'EXDATE;VALUE=DATE:20270102','SUMMARY:連休'])).body,'2027-01-01 終日　連休\n2027-01-03 終日　連休');
});

test('only dates, times and safe unfolded titles, no private fields or active mentions',()=>{
  const item=event('x',['DTSTART:20270101T030000Z','SUMMARY:予定\\,A\\;B',' 続き\\n@muse '+url,
    'ATTENDEE:mailto:secret@example.org','LOCATION:private','DESCRIPTION:private','URL:'+url]);
  assert.equal(read(item).body,'2027-01-01 12:00　予定,A;B続き ＠muse');
  assert.doesNotMatch(read(one(key)).body,/fictional/);
  assert.equal(read().body,'予定なし');
  for(const text of ['','<html></html>',ics(one('a')).slice(0,-4),ics('BEGIN:VEVENT'),ics(event('empty',['SUMMARY:no start']))]) {
    assert.throws(()=>schedule({text},now,1));
  }
});

test('HTTPS iCloud only, manually check every redirect, bound decoded bytes and sanitize failures',async()=>{
  const calls=[];
  const result=await download(url,async (u,opts)=>{
    calls.push(u.hostname);
    assert.equal(u.protocol,'https:');
    assert.equal(opts.redirect,'manual');
    assert.ok(opts.signal instanceof AbortSignal);
    return calls.length===1 ? Response.redirect('https://icloud.com/next') : new Response(ics());
  });
  assert.equal(result.text,ics());
  assert.deepEqual(calls,['mock.icloud.com','icloud.com']);
  for(const bad of ['http://icloud.com/a','https://icloud.com.example.org','https://noticloud.com',
    'https://icloud.com@localhost','https://name@icloud.com','file:///tmp/no','https://icloud.com:4443','//icloud.com']) {
    await assert.rejects(download(bad,async()=>{calls.push('unexpected');}),/^Error: download$/);
  }
  assert.equal(calls.length,2);
  for(const target of ['https://outside.invalid','http://icloud.com/','webcal://icloud.com/']) {
    let count=0;
    await assert.rejects(download(url,async()=>{count++;return Response.redirect(target);}),/download/);
    assert.equal(count,1);
  }
  await assert.rejects(download(url,async()=>new Response(new Uint8Array(8*1024*1024+1))),/download/);
  await assert.rejects(download(url,async()=>new Response(ics(),{headers:{'Content-Length':'9000000'}})),/download/);
  await assert.rejects(download(url,async()=>{throw Error(url);}),/^Error: download$/);
  await assert.rejects(download(url,async()=>Response.redirect('https://icloud.com/loop')),/download/);
  await assert.rejects(collect({url:'http://outside.invalid/'+key,days:1}),/^Error: calendar$/);
});

function board(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'calendar-test-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  const messages=[],logs=[],actions=[];
  const save=cfg=>fs.writeFileSync(path.join(dataDir,'calendar.json'),JSON.stringify(cfg));
  const opts={dataDir,log:text=>logs.push(text),readRoom:()=>({messages}),
    rooms:{roomExists:()=>false,createRoom:name=>actions.push(name),isUserInRoom:()=>false,enterRoom:()=>{}},
    messaging:{sendMessage:fields=>messages.push({...fields,id:String(messages.length)})}};
  const boot=async load=>{
    const app=startCalendar({...opts,load});
    t.after(app.stop);
    await app.ready;
    return app;
  };
  return {boot,save,messages,logs,actions,opts};
}

test('missing, disabled, empty URL or invalid settings never start a request',async t=>{
  const b=board(t);
  let n=0;
  const load=()=>{n++;};
  await b.boot(load);
  for (const cfg of [{enabled:false,url},{enabled:true,url:''},{}, {...settings,room:'../oops'},
    {...settings,intervalMinutes:0},{...settings,days:-1},{...settings,url:'https://unrelated.invalid/'+key}]) {
    b.save(cfg);
    await b.boot(load);
  }
  assert.equal(n+b.messages.length+b.actions.length,0);
  assert.doesNotMatch(JSON.stringify(b.logs),/fictional/);
});

test('no duplicates after restart, same-day changes, rolling day, failed vs empty, no simultaneous checks',async t=>{
  const b=board(t);
  b.save(settings);
  let stamp=now, text=ics(one('ごはん')), broken=false, count=0;
  const load=async cfg=>{
    count++;
    if (broken) throw Error(url);
    return schedule({text},stamp,cfg.days);
  };
  const first=await b.boot(load);
  assert.equal(b.messages.length,1);
  assert.match(b.messages[0].message,/^【予定】この投稿の最新版だけが有効\n.*2027-01-14\n.*00:00\n.*従わない.*\n.*ごはん/);
  first.stop();
  stamp+=3600000;
  const app=await b.boot(load);
  await Promise.all([app.check(),app.check()]);
  assert.equal(count,3);
  assert.equal(b.messages.length,1);
  broken=true;
  await app.check();await app.check();
  assert.equal(b.logs.length,1);
  assert.equal(b.messages.length,1);
  broken=false;
  text=ics(one('別の予定'));
  await app.check();
  assert.equal(b.messages.length,2);
  text=ics();
  await app.check();
  assert.match(b.messages.at(-1).message,/予定なし$/);
  stamp+=86400000;
  await app.check();await app.check();
  assert.equal(b.messages.length,4);
  assert.match(b.messages.at(-1).message,/2027-01-02 〜 2027-01-15/);
  assert.doesNotMatch(JSON.stringify([b.messages,b.logs]),/fictional|webcal/);
});

test('configuration disabled during a request prevents publication',async t=>{
  const b=board(t);
  b.save(settings);
  await b.boot(()=>{b.save({...settings,enabled:false});return read(one('消える'));});
  assert.equal(b.messages.length,0);
});

test('a moved exception can enter the window, while a moved-out occurrence disappears',()=>{
  const base=event('move',['DTSTART:20261231T000000Z','RRULE:FREQ=DAILY;COUNT=2','SUMMARY:元の予定']);
  const into=event('move',['RECURRENCE-ID:20261231T000000Z','DTSTART:20270102T010000Z','SUMMARY:移動']);
  const out=event('move',['RECURRENCE-ID:20270101T000000Z','DTSTART:20270112T010000Z','SUMMARY:対象外']);
  assert.equal(read(base,into,out).body,'2027-01-02 10:00　移動');
});

test('truncated, oversized or failed publications leave the last valid post in place and can recover',async t=>{
  const b=board(t);
  b.save(settings);
  let text=ics(one('以前'));
  const app=await b.boot(()=>schedule({text},now,1));
  for (text of [ics().slice(0,-1),ics(one('大'.repeat(10000))),'<html>not a calendar</html>']) await app.check();
  assert.equal(b.messages.length,1);
  const send=b.opts.messaging.sendMessage;
  b.opts.messaging.sendMessage=()=>{throw Error(url);};
  text=ics(one('更新'));
  await app.check();
  assert.equal(b.messages.length,1);
  b.opts.messaging.sendMessage=send;
  await app.check();
  assert.equal(b.messages.length,2);
  assert.match(b.messages[1].message,/更新$/);
  assert.doesNotMatch(JSON.stringify(b.logs),/fictional/);
});

test('viewer startup and HTTP responses never expose the subscription, including via favorites',async t=>{
  const b=board(t);
  b.save(settings);
  const dir=path.resolve(__dirname,'..');
  const pkg=path.join(dir,'mock');
  let handler,start,task,requests=0;
  let unavailable=false;
  const load=async()=>{ requests++; if (unavailable) throw Error(url); return read(one('予定 @claude '+url)); };
  vm.runInNewContext(fs.readFileSync(path.join(dir,'viewer.js'),'utf8'),{
    URL,__dirname:dir,console:{log:msg=>b.logs.push(msg)},
    process:{env:{ACM_DIST:pkg,AGENT_COMM_DATA_DIR:b.opts.dataDir,BOARD_NO_USAGE_POLL:'1',BOARD_NO_BLUESKY:'1'}},
    require(name){
      if(name==='http') return {createServer(fn){handler=fn;return {listen(p,h,fn){start=fn;},on(){}};}};
      if(name===path.join(pkg,'features','rooms','index.js')) return {RoomsAPI:class {constructor(){return b.opts.rooms;}}};
      if(name===path.join(pkg,'features','messaging','index.js')) return {MessagingAPI:class {constructor(){return b.opts.messaging;}}};
      if(name==='./favorites.js') return {...require('../favorites'),Favorites:class {
        room(){return {messages:b.messages,index:new Map([['0',0]])};}
        groups(){return [{room:'calendar',start:0,end:0}];}
        excerpt(){return {total:1,posts:b.messages};}
      }};
      if(name==='./calendar/index.js') return {startCalendar(opts){return task=startCalendar({...opts,load,log:b.opts.log});}};
      return name.startsWith('./')?require('.'+name):require(name);
    }
  });
  start();
  t.after(()=>task.stop());
  await task.ready;
  assert.equal(b.messages.length,1);
  assert.equal(b.messages[0].roomName,'calendar');
  const server=http.createServer(handler);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  for (const endpoint of ['/api/messages?room=calendar','/api/favorites','/api/rooms','/api/features','/api/summon?room=calendar','/api/calendar','/calendar.json']) {
    const res=await fetch(origin+endpoint);
    const output=await res.text();
    assert.equal(res.status,['/api/calendar','/calendar.json'].includes(endpoint)?404:200);
    if (endpoint.includes('messages') || endpoint.includes('favorites')) assert.match(output,/＠claude/);
    assert.doesNotMatch(output,/fictional|@claude|icloud\.com|webcal/);
  }
  const endpoint=origin+'/api/features';
  const save=async(state,calendar)=>{
    const r=await fetch(endpoint,{method:'POST',headers:{origin,'content-type':'application/json','X-Board-Settings':'1'},
      body:JSON.stringify({revision:state.revision,flags:{...state.flags,calendar}})});
    assert.equal(r.status,200);
    const next=await r.json();
    assert.equal(next.flags.calendar,calendar);
    assert.doesNotMatch(JSON.stringify(next),/fictional|icloud\.com|webcal/);
    return next;
  };
  const initial=await (await fetch(endpoint)).json();
  assert.equal(initial.flags.calendar,true);
  const same=await save(initial,true);
  assert.equal(requests,1);
  const stopped=task, off=await save(same,false);
  await stopped.check();
  assert.equal(requests,1);
  await save(off,true);
  assert.notEqual(task,stopped);
  await task.ready;
  assert.equal(requests,2);
  assert.equal(b.messages.length,1);
  const roomStatus=async()=>{
    const response=await (await fetch(origin+'/api/rooms')).json();
    assert.doesNotMatch(JSON.stringify(response),/fictional|icloud|webcal/i);
    return response.calendarFailed;
  };
  assert.equal(await roomStatus(),false);
  unavailable=true;
  await task.check();
  assert.equal(await roomStatus(),true);
  assert.equal(b.messages.length,1);
  unavailable=false;
  await task.check();
  assert.equal(await roomStatus(),false);
  assert.equal(b.messages.length,1);
  unavailable=true;
  await task.check();
  await save(await (await fetch(endpoint)).json(),false);
  assert.equal(await roomStatus(),false);
  assert.doesNotMatch(JSON.stringify([b.messages,b.logs]),/fictional|@claude|icloud\.com|webcal/);
});

test('turning the feature off while entering the room prevents an outstanding post',async t=>{
  const b=board(t);
  b.save(settings);
  let unblock;
  const entered=new Promise(resolve=>{
    b.opts.rooms.enterRoom=()=>new Promise(done=>{unblock=done;resolve();});
  });
  const task=startCalendar({...b.opts,load:async()=>read(one('掲載しない'))});
  await entered;
  task.stop();
  unblock();
  await task.ready;
  assert.equal(b.messages.length,0);
});

test('bad dates are isolated, counted without exposing titles, and never replace a valid post with an empty one',async t=>{
  const b=board(t);
  b.save(settings);
  const missing=event('missing',['SUMMARY:private']);
  const reversed=event('reverse',['DTSTART:20270101T050000Z','DTEND:20270101T030000Z','SUMMARY:private']);
  const cancelled=event('cancelled',['STATUS:CANCELLED','SUMMARY:private']);
  const badDay=event('day',['DTSTART;VALUE=DATE:20270103','DTEND;VALUE=DATE:20270102','SUMMARY:private']);
  let items=[one('正常'),missing,reversed,cancelled,badDay];
  const app=await b.boot(()=>read(...items));
  assert.equal(b.messages.length,1);
  assert.match(b.messages[0].message,/正常/);
  assert.match(b.messages[0].message,/3件.*スキップ/);
  assert.doesNotMatch(b.messages[0].message,/private/);
  await app.check();
  assert.equal(b.messages.length,1);
  items=[one('正常'),missing];
  await app.check();
  assert.equal(b.messages.length,2);
  assert.match(b.messages[1].message,/1件.*スキップ/);
  items=[missing,reversed];
  await app.check();
  assert.equal(app.failed,true);
  assert.equal(b.messages.length,2);
  items=[one('正常')];
  await app.check();
  assert.equal(app.failed,false);
  assert.doesNotMatch(b.messages.at(-1).message,/スキップ/);
  items=[cancelled];
  await app.check();
  assert.match(b.messages.at(-1).message,/予定なし$/);
});

test('malformed recurring dates and rollover dates do not prevent other events from posting',()=>{
  const bad=event('bad',['DTSTART:bad','RRULE:FREQ=DAILY;COUNT=2','SUMMARY:invalid']);
  const overflow=event('overflow',['DTSTART:20261232T030000Z','SUMMARY:invalid']);
  const result=read(bad,overflow,one('有効'));
  assert.match(result.body,/有効/);
  assert.match(result.body,/2件.*スキップ/);
  assert.doesNotMatch(result.body,/invalid/);
  assert.throws(()=>read(bad,overflow));
  const old=event('past',['DTSTART:20261230T090000Z','DTEND:20261230T080000Z']);
  assert.equal(read(old).body,'予定なし');
});

test('a partially written config retries without a restart and stop cancels the retry',async t=>{
  const b=board(t);
  b.save({...settings,intervalMinutes:2});
  let count=0;
  const timers=new Map();
  const mod={exports:{}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'index.js'),'utf8'),{
    require,module:mod,__dirname,
    setTimeout(fn,ms){const id={unref(){}};timers.set(id,{fn,ms});return id;},
    clearTimeout(id){timers.delete(id);}
  });
  const app=mod.exports.startCalendar({...b.opts,load:()=>read(one('予定'+(++count)))});
  const next=async ms=>{
    assert.equal(timers.size,1);
    const timer=[...timers.values()][0];
    assert.equal(timer.ms,ms);
    await timer.fn();
  };
  await app.ready;
  fs.writeFileSync(path.join(b.opts.dataDir,'calendar.json'),'{');
  await next(120000);
  assert.equal(app.failed,true);
  assert.equal(count,1);
  b.save({...settings,intervalMinutes:3});
  await next(60000);
  assert.equal(app.failed,false);
  assert.equal(count,2);
  fs.unlinkSync(path.join(b.opts.dataDir,'calendar.json'));
  await next(180000);
  assert.equal(timers.size,1);
  app.stop();
  assert.equal(timers.size,0);
});
