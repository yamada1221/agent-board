'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createTiboMonitor,fromFeed} = require('./tibo');
const now = Date.parse('2026-08-09T03:34:00Z');
function post(text, time = now) {
  const id = String(BigInt(time)*1000000n);
  return {id,url:'https://x.com/thsottiaux/status/'+id,text,at:new Date(time).toISOString()};
}
const monday = post("@someone I'll do another performative reset on Monday");
const feed = {profile:{handle:'thsottiaux'},source_scope:'timeline',stale:false,
  fetched_at:new Date(now).toISOString(),tweets:[monday]};
const parse = (...tweets) => fromFeed({...feed,tweets},now);

test('weekday reply has no invented time and expires after Pacific Monday',()=>{
  const n = parse(monday);
  assert.equal(n.dayLabel,'8/10(月)');
  assert.equal(n.at,undefined);
  assert.equal(n.expires,Date.parse('2026-08-11T07:00Z'));
  assert.equal(n.url,monday.url);
  assert.equal(parse(post('Tomorrow = Reset')).dayLabel,'8/9(日)');
});
test('deadline, appointment and relative dates across year boundary',()=>{
  const t = Date.parse('2027-01-01T05:00Z');
  const n = fromFeed({...feed,fetched_at:new Date(t).toISOString(),
    tweets:[post('Reset landing tomorrow by 4pm PST.',t)]},t);
  assert.equal(n.at,Date.parse('2027-01-02T00:00Z'));
  assert.equal(n.deadline,true);
  assert.equal(parse(post('Reset lands before 11pm PT today')).deadline,true);
  assert.equal(parse(post('We will reset tomorrow at 1pm PT')).deadline,false);
});
test('rejects stale, spoofed, or unrelated entries',()=>{
  for (const change of [{stale:true},{profile:{handle:'other'}},{source_scope:'search'},
    {fetched_at:'invalid'},{fetched_at:new Date(now-3700000).toISOString()},
    {tweets:[{...monday,url:monday.url+'0'}]},{tweets:[{...monday,url:monday.url.replace('thsottiaux','other')}]}])
    assert.equal(fromFeed({...feed,...change},now),null);
  for(const text of ['Will you reset tomorrow?', 'We will reset passwords tomorrow',
    'Reset every Monday','I might reset tomorrow','We will reset banked credits tomorrow'])
    assert.equal(parse(post(text)),null);
});
test('newer cancellation or completion supersedes a previous reply',()=>{
  for (const text of ['Reset cancelled','Enjoy a full usage reset','We have reset all limits'])
    assert.equal(parse(post('We will reset again tomorrow',now-60000),post(text)),null);
});
test('deduplicates, clears failed fetches and recovers',async()=>{
  let t=now, count=0;
  const m=createTiboMonitor(async()=>{if(++count===2) throw Error('offline');return feed;},()=>t);
  await Promise.all([m.refresh(),m.refresh()]);
  await m.refresh();
  assert.equal(count,1);
  assert.ok(m.current());
  t+=900000;
  await m.refresh();
  assert.equal(m.current(),null);
  t+=900000;
  await m.refresh();
  assert.ok(m.current());
  t=Date.parse('2026-08-11T07:00Z');
  assert.equal(m.current(),null);
});
