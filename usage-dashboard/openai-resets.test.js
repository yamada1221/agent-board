'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {parseNotice,createResetMonitor} = require('./openai-resets');
const now = Date.parse('2027-01-01T00:00Z');
const time = 'January 5, 2027 at 9:30 AM PT';
const at = Date.parse('2027-01-05T17:30Z');
const body = '<p>We will reset <b>Codex</b> usage limits for Plus and Pro users on ' + time + '.</p>';
test('preserves plan and limit wording and parses Pacific time', () => {
  assert.deepEqual(parseNotice(body,now),{at,detail:'We will reset Codex usage limits for Plus and Pro users on '+time+'.'});
  assert.equal(parseNotice(body.replace(time,'July 5 at 9:30 AM PT'),Date.parse('2027-07-01')).at, Date.parse('2027-07-05T16:30Z'));
  assert.equal(parseNotice('<li>ChatGPT rate limits will be reset on 2027-01-05T17:30:00Z.</li>',now).at,at);
});
test('rejects ordinary resets, banked credits, other products and ambiguous dates', () => {
  for (const html of [
    body.replace('Codex','Claude'),body.replace('Codex','Muse'),body.replace('will','may'),
    body.replace('will reset','will reset banked'),body.replace('Plus','every'),
    body.replace(time,'tomorrow'),body.replace(time,'February 30 at 10 AM UTC'),
    body.replace(time,'January 2 at 12:00'),body.replace(time,'January 5, 2026 at 8 PM PT'),
    '<script>'+body+'</script>','<p>ChatGPT usage limits will reset as usual on '+time+'</p>'
  ]) assert.equal(parseNotice(html,now),null,html);
  assert.equal(parseNotice(body,at),null);
});
test('shares requests, updates after rescheduling and hides expired notices',async () => {
  let t=now, calls=0, page=body;
  const monitor=createResetMonitor(async () => {calls++; return page;},()=>t);
  await Promise.all([monitor.refresh(),monitor.refresh()]);
  await monitor.refresh();
  assert.equal(calls,2);
  assert.equal(monitor.current().at,at);
  page=body.replace('January 5','January 6');
  t+=3600000;
  await monitor.refresh();
  assert.equal(monitor.current().at,at+86400000);
  t=at+86400000;
  assert.equal(monitor.current(),null);
});
test('conflicts, withdrawals and network errors do not show stale notices',async () => {
  let t=now, other=body;
  const monitor=createResetMonitor(async url=>{
    if (!other) throw Error('offline');
    return url.includes('help.') ? other : body;
  },()=>t);
  for (other of [body.replace('January 5','January 6'),body.replace('will reset','cancelled the reset of'),null]) {
    await monitor.refresh();
    assert.equal(monitor.current(),null);
    t+=3600000;
  }
  other=body;
  await monitor.refresh();
  assert.ok(monitor.current());
  t+=3600000;
  other=null;
  await monitor.refresh();
  assert.equal(monitor.current(),null);
  other=body;
  t+=900000;
  await monitor.refresh();
  assert.ok(monitor.current());
});
