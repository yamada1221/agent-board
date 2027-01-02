'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');

// Exercise the actual viewer HTTP handler with mocked board/collector
// dependencies; no account login, real usage request or board data access.
test('viewer handles HTTP requests and restricts usage access to local clients', async t => {
  let handler, start, poll, reads = 0, writes = 0, fail = false;
  let officialNotice = null, tiboNotice = null;
  let officialRefreshes = 0, tiboRefreshes = 0;
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'viewer-flags-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const timers = new Set();
  const source = fs.readFileSync(path.join(__dirname, '..', 'viewer.js'), 'utf8');
  vm.runInNewContext(source, {
    URL, process: {env: {AGENT_COMM_DATA_DIR:dir,BOARD_NO_BLUESKY:'1', BOARD_NO_CALENDAR:'1', BOARD_NO_OPEN:'1'}}, console: {log(){}},
    setInterval(fn, ms) {
      assert.equal(ms, 300000);
      poll = fn;
      const timer = {unref(){}};
      timers.add(timer);
      return timer;
    },
    clearInterval(timer) { timers.delete(timer); },
    __dirname: path.join(__dirname, '..'),
    require(name) {
      if (name === 'http') return {createServer(fn) {
        handler = fn; return {listen(port,host,fn) { start = fn; }, on() {}};
      }};
      if (name.endsWith(path.join('features', 'rooms', 'index.js'))) return {RoomsAPI: class {}};
      if (name.endsWith(path.join('features', 'messaging', 'index.js'))) return {MessagingAPI: class {}};
      if (name === './features.js') return require('../features');
      if (name.startsWith('./media/')) return require('.' + name);
      if (name === './favorites.js') return {Favorites: class {}, FavoriteError: class extends Error {}};
      if (name === './usage-dashboard/history.js') return {
        SAMPLE_MS: require('./history').SAMPLE_MS,
        createHistory: () => async (_, include) => {
          writes++;
          if (fail) throw Error('disk error');
          return include ? [] : undefined;
        }
      };
      if (name === './usage-dashboard/dashboard.js') return {createDashboard: () => ({get: async () => {
        reads++; return {providers: [{provider:'codex', limits:[]}]};
      }})};
      if (name === './usage-dashboard/claude-usage.js') return {createClaudeRefresh: () => async () => false};
      // Keep reset announcements deterministic and never contact either external feed.
      if (name === './usage-dashboard/openai-resets') return {createResetMonitor: () => ({
        refresh: () => { officialRefreshes++; },
        current: () => officialNotice
      })};
      if (name === './usage-dashboard/tibo') return {createTiboMonitor: () => ({
        refresh: () => { tiboRefreshes++; },
        current: () => tiboNotice
      })};
      return require(name);
    }
  });
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = (headers, path = '/api/usage') => new Promise((resolve, reject) => {
    http.get({hostname:'127.0.0.1', port:server.address().port, path, headers, signal:AbortSignal.timeout(5000)}, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        const json = res.headers['content-type']?.startsWith('application/json');
        resolve({status:res.statusCode, headers:res.headers, data:json ? JSON.parse(data) : data});
      });
    }).on('error', reject);
  });
  await t.test('invalid URL returns 400 and the same server still serves the viewer', async () => {
    assert.equal((await request({}, '//')).status, 400);
    const page = await request({}, '/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
  });
  for (const host of ['localhost:8787','127.0.0.1:8787']) {
    const r = await request({host, origin:'http://' + host, 'sec-fetch-site':'same-origin'});
    assert.equal(r.status,200,host);
    assert.equal(r.headers['cache-control'],'no-store');
    assert.equal(r.data.providers[0].provider,'codex');
    assert.equal(r.data.history, undefined);
    assert.equal(r.data.openaiReset, undefined);
  }
  for (const headers of [
    {host:'127.0.1:8787'},
    {host:'localhost.evil.example:8787'},
    {host:'evil.example:8787'},
    {host:'localhost:8787', origin:'https://evil.example'},
    {host:'127.0.0.1:8787','sec-fetch-site':'cross-site'}
  ]) assert.equal((await request(headers)).status,403,JSON.stringify(headers));
  const history = '/api/usage?history=1';
  assert.equal((await request({host:'localhost:8787', origin:'https://evil.example'}, history)).status,403);
  tiboNotice = {source:'tibo', dayLabel:'1/3(日)', expires:Date.parse('2027-01-04T08:00:00Z')};
  const withHistory = await request({host:'localhost:8787'}, history);
  assert.equal(withHistory.status,200);
  assert.deepEqual(withHistory.data.history, []);
  assert.deepEqual(withHistory.data.openaiReset, tiboNotice);
  assert.equal(reads,3);
  assert.equal(writes,3);
  fail = true;
  officialNotice = {at:Date.parse('2027-01-03T18:00:00Z'), detail:'Official notice'};
  const degraded = await request({host:'localhost:8787'}, history);
  assert.equal(degraded.data.historyError,true);
  assert.equal(degraded.data.providers[0].provider,'codex');
  assert.deepEqual(degraded.data.openaiReset, officialNotice);
  assert.equal(poll,undefined);
  start();
  await poll();
  assert.equal(reads,6);
  assert.equal(writes,6);

  await t.test('settings require an explicit same-origin save and control routes and polling', async () => {
    fail = false;
    const origin = 'http://127.0.0.1:' + server.address().port;
    const endpoint = origin + '/api/features';
    const headers = {origin,'Content-Type':'application/json','X-Board-Settings':'1'};
    const initial = await (await fetch(endpoint)).json();
    const flags = Object.fromEntries(Object.keys(initial.flags).map(k => [k,false]));
    const save = (state, h = headers) => fetch(endpoint, {method:'POST',headers:h,body:JSON.stringify(state)});
    const basic = {revision:initial.revision,flags};
    for (const h of [{origin},{...headers,origin:''},{...headers,origin:'https://example.org'},
      {...headers,'Content-Type':'text/plain'},{...headers,'X-Board-Settings':'0'}]) {
      assert.equal((await save(basic,h)).status,403);
    }
    assert.equal((await save({})).status,400);
    assert.equal(timers.size,1);
    const off = await (await save(basic)).json();
    assert.deepEqual(off.flags,flags);
    assert.equal((await save(basic)).status,409);
    assert.equal(timers.size,0);
    for (const route of ['/api/usage','/api/favorites','/api/summon','/api/messages?room=test&favOnly=1',
      '/images/file.png','/room-images/lounge/file.png']) {
      assert.equal((await fetch(origin+route)).status,403,route);
    }
    assert.equal((await fetch(origin+'/api/post',{method:'POST',headers:{'Content-Type':'multipart/form-data','X-Board-Images':'1'}})).status,403);
    assert.equal(reads,6);
    assert.equal(officialRefreshes,6);
    assert.equal(tiboRefreshes,6);
    officialNotice = tiboNotice = null;
    const live = await (await save({revision:off.revision,flags:{...flags,usage:true}})).json();
    const liveUsage = await (await fetch(origin+history)).json();
    assert.equal(liveUsage.history,undefined);
    assert.equal(liveUsage.openaiReset,null);
    assert.equal(reads,7);
    assert.equal(writes,6);
    assert.equal(timers.size,0);
    const both = await (await save({revision:live.revision,flags:{...live.flags,history:true}})).json();
    await save(both);
    assert.equal(timers.size,1);
    assert.equal(reads,8);
    assert.equal(writes,7);
    assert.equal(officialRefreshes,reads);
    assert.equal(tiboRefreshes,reads);
  });
});
