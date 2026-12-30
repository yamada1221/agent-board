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
  const source = fs.readFileSync(path.join(__dirname, '..', 'viewer.js'), 'utf8');
  vm.runInNewContext(source, {
    URL, process: {env: {BOARD_NO_BLUESKY:'1', BOARD_NO_OPEN:'1'}}, console: {log(){}},
    setInterval(fn, ms) {
      assert.equal(ms, 300000);
      poll = fn;
      return {unref(){}};
    },
    __dirname: path.join(__dirname, '..'),
    require(name) {
      if (name === 'http') return {createServer(fn) {
        handler = fn; return {listen(port,host,fn) { start = fn; }, on() {}};
      }};
      if (name.endsWith(path.join('features', 'rooms', 'index.js'))) return {RoomsAPI: class {}};
      if (name.endsWith(path.join('features', 'messaging', 'index.js'))) return {MessagingAPI: class {}};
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
  assert.deepEqual((await request({host:'localhost:8787'}, history)).data.history, []);
  assert.equal(reads,3);
  assert.equal(writes,3);
  fail = true;
  const degraded = await request({host:'localhost:8787'}, history);
  assert.equal(degraded.data.historyError,true);
  assert.equal(degraded.data.providers[0].provider,'codex');
  assert.equal(poll,undefined);
  start();
  await poll();
  assert.equal(reads,6);
  assert.equal(writes,6);
});
