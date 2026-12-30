'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');

// Exercise the actual viewer /api/usage handler with mocked board/collector
// dependencies; no account login, real usage request or board data access.
test('usage API allows both loopback hosts and rejects unsafe hosts/origins', async t => {
  let handler, reads = 0;
  const source = fs.readFileSync(path.join(__dirname, '..', 'viewer.js'), 'utf8');
  vm.runInNewContext(source, {
    URL, process, console, __dirname: path.join(__dirname, '..'),
    require(name) {
      if (name === 'http') return {createServer(fn) {
        handler = fn; return {listen() {}, on() {}};
      }};
      if (name.endsWith(path.join('features', 'rooms', 'index.js'))) return {RoomsAPI: class {}};
      if (name.endsWith(path.join('features', 'messaging', 'index.js'))) return {MessagingAPI: class {}};
      if (name.startsWith('./media/')) return require('.' + name);
      if (name === './favorites.js') return {Favorites: class {}, FavoriteError: class extends Error {}};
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
  const request = headers => new Promise((resolve, reject) => {
    http.get({hostname:'127.0.0.1', port:server.address().port, path:'/api/usage', headers}, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({status:res.statusCode, headers:res.headers, data:JSON.parse(data)}));
    }).on('error', reject);
  });
  for (const host of ['localhost:8787','127.0.0.1:8787']) {
    const r = await request({host, origin:'http://' + host, 'sec-fetch-site':'same-origin'});
    assert.equal(r.status,200,host);
    assert.equal(r.headers['cache-control'],'no-store');
    assert.equal(r.data.providers[0].provider,'codex');
  }
  for (const headers of [
    {host:'127.0.1:8787'},
    {host:'localhost.evil.example:8787'},
    {host:'evil.example:8787'},
    {host:'localhost:8787', origin:'https://evil.example'},
    {host:'127.0.0.1:8787','sec-fetch-site':'cross-site'}
  ]) assert.equal((await request(headers)).status,403,JSON.stringify(headers));
  assert.equal(reads,2);
});
