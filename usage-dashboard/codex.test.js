'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCodexUsage, readCodexUsage } = require('./codex');

const observedAt = '2026-12-29T10:00:00.000Z';
const reset = 1798581600;

test('normalizes multi-bucket usage, deduplicates legacy and omits reset credit IDs', () => {
  const data = normalizeCodexUsage({
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 99, windowDurationMins: 300 }
    },
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        limitName: 'Main',
        planType: 'plus',
        primary: { usedPercent: 27.5, windowDurationMins: 300, resetsAt: reset },
        secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: null },
      },
      reserve: {
        limitName: 'Reserve',
        primary: { usedPercent: 65, windowDurationMins: 180, resetsAt: reset + 20 },
      },
    },
    rateLimitResetCredits: { availableCount: 2, credits: [{ id: 'PRIVATE' }] }
  }, observedAt);
  assert.equal(data.provider, 'codex');
  assert.equal(data.observedAt, observedAt);
  assert.equal(data.planType, 'plus');
  assert.equal(data.resetCreditsAvailable, 2);
  assert.equal(JSON.stringify(data).includes('PRIVATE'), false);
  assert.deepEqual(data.limits, [
    { id: 'codex:primary', label: 'Main 5時間枠', usedPercent: 27.5, windowMinutes: 300, resetsAt: new Date(reset * 1000).toISOString() },
    { id: 'codex:secondary', label: 'Main 7日枠', usedPercent: 0, windowMinutes: 10080, resetsAt: null },
    { id: 'reserve:primary', label: 'Reserve 3時間枠', usedPercent: 65, windowMinutes: 180, resetsAt: new Date((reset + 20) * 1000).toISOString() },
  ]);
});

test('legacy-only response and unknown/reset duration fields', () => {
  const data = normalizeCodexUsage({
    rateLimits: {
      primary: { usedPercent: 35, windowDurationMins: null, resetsAt: 'not a timestamp' },
      secondary: { usedPercent: null, resetsAt: reset },
    }
  }, observedAt);
  assert.deepEqual(data.limits, [
    { id: 'codex:primary', label: 'codex primary', usedPercent: 35, windowMinutes: null, resetsAt: null },
  ]);
  assert.equal(data.resetCreditsAvailable, undefined);
});

test('rejects empty and invalid percentages rather than estimating', () => {
  for (const result of [{}, { rateLimits: { primary: { usedPercent: -1 } } }, { rateLimits: { primary: { usedPercent: 101 } } }, { rateLimits: { primary: { usedPercent: '12' } } }]) {
    assert.throws(() => normalizeCodexUsage(result), { code: 'CODEX_USAGE_UNAVAILABLE' });
  }
});

function fake(options = {}) {
  const program = `
    const lines = require('node:readline').createInterface({input:process.stdin,crlfDelay:Infinity});
    let state = 0;
    const scenario = ${JSON.stringify(options.scenario ?? 'ok')};
    const respond = data => console.log(JSON.stringify(data));
    lines.on('line', line => {
      const msg = JSON.parse(line);
      if (scenario === 'timeout') return;
      if (scenario === 'invalid-json') { console.log('not-json'); return; }
      if (scenario === 'exit') { process.exit(9); }
      if (state === 0 && msg.method === 'initialize' && msg.id === 0 && msg.params.clientInfo.name) {
        state = 1;
        respond({id:0,result:{userAgent:'test'}});
      } else if (state === 1 && msg.method === 'initialized' && !Object.hasOwn(msg, 'id')) {
        state = 2;
        respond({method:'account/rateLimits/updated',params:{}});
      } else if (state === 2 && msg.method === 'account/rateLimits/read' && msg.id === 1) {
        state = 3;
        if (scenario === 'rpc-error') {
          respond({id:1,error:{code:-32600,message:'secret',data:{reason:'usageUnavailable'}}});
        } else {
          respond({id:1,result:{rateLimits:{limitId:'codex', primary:{usedPercent:12,windowDurationMins:300,resetsAt:1798581600}}}});
        }
      } else {
        process.exit(4);
      }
    });
    lines.on('close', () => process.exit(0));
  `;
  return readCodexUsage({
    command: process.execPath,
    args: ['-e', program],
    timeoutMs: options.timeoutMs ?? 3000,
  });
}

test('performs public app-server initialize, notification and read-only RPC', async () => {
  const data = await fake();
  assert.equal(data.limits[0].usedPercent, 12);
  assert.equal(data.limits[0].windowMinutes, 300);
});

test('reports unavailable without leaking server error message', async () => {
  await assert.rejects(fake({ scenario: 'rpc-error' }), err => {
    assert.equal(err.code, 'CODEX_USAGE_UNAVAILABLE');
    assert.equal(err.message.includes('secret'), false);
    return true;
  });
});

test('invalid JSON and early exit are handled', async () => {
  await assert.rejects(fake({ scenario: 'invalid-json' }), { code: 'CODEX_INVALID_RESPONSE' });
  await assert.rejects(fake({ scenario: 'exit' }), { code: 'CODEX_EARLY_EXIT' });
});

test('timeout rejects and closes fake CLI', async () => {
  await assert.rejects(fake({ scenario: 'timeout', timeoutMs: 100 }), { code: 'CODEX_TIMEOUT' });
});

test('nonexistent executable is handled', async () => {
  await assert.rejects(readCodexUsage({ command: '__nonexistent_codex_test__', args: [], timeoutMs: 1000 }), { code: 'CODEX_SPAWN_FAILED' });
});
