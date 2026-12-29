'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function isoSeconds(seconds) {
  if (!Number.isFinite(seconds)) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function durationLabel(minutes, slot) {
  if (minutes == null) return slot;
  if (minutes % 1440 === 0) return (minutes / 1440) + '日枠';
  if (minutes % 60 === 0) return (minutes / 60) + '時間枠';
  return minutes + '分枠';
}

function usageError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Normalize the public Codex app-server account/rateLimits/read result.
 * Do not assume a particular window duration, provider bucket or plan.
 */
function normalizeCodexUsage(result, observedAt = new Date()) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw usageError('Codex usage response is invalid', 'CODEX_INVALID_USAGE');
  }
  const buckets = new Map();
  const legacy = result.rateLimits;
  const multiple = result.rateLimitsByLimitId;
  const validBucket = b => b && typeof b === 'object' && !Array.isArray(b);
  const bucketId = (b, fallback) => typeof b.limitId === 'string' && b.limitId
    ? b.limitId : fallback;
  if (validBucket(legacy)) buckets.set(bucketId(legacy, 'codex'), legacy);
  if (validBucket(multiple)) {
    for (const [key, bucket] of Object.entries(multiple)) {
      if (validBucket(bucket)) buckets.set(bucketId(bucket, key), bucket);
    }
  }

  const limits = [];
  let planType = null;
  for (const [id, bucket] of buckets) {
    if (id === 'codex' || planType == null) {
      if (typeof bucket.planType === 'string') planType = bucket.planType;
    }
    const name = typeof bucket.limitName === 'string' && bucket.limitName
      ? bucket.limitName : id;
    for (const slot of ['primary', 'secondary']) {
      const w = bucket[slot];
      if (!w || typeof w !== 'object') continue;
      if (!Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) continue;
      const minutes = Number.isFinite(w.windowDurationMins) && w.windowDurationMins > 0
        ? w.windowDurationMins : null;
      limits.push({
        id: id + ':' + slot,
        label: name + ' ' + durationLabel(minutes, slot),
        usedPercent: w.usedPercent,
        resetsAt: isoSeconds(w.resetsAt),
        windowMinutes: minutes,
      });
    }
  }

  if (!limits.length) {
    throw usageError('Codex usage windows unavailable', 'CODEX_USAGE_UNAVAILABLE');
  }

  const normalized = {
    provider: 'codex',
    observedAt: new Date(observedAt).toISOString(),
    limits,
  };
  if (planType != null) normalized.planType = planType;
  const resetCredits = result.rateLimitResetCredits?.availableCount;
  if (Number.isSafeInteger(resetCredits) && resetCredits >= 0) {
    normalized.resetCreditsAvailable = resetCredits;
  }
  return normalized;
}

/**
 * Read usage without running a model turn, starting a conversation or copying
 * any login credential. Use the local Codex CLI's existing authentication.
 * An explicit command/args override is intended for trusted local deployment
 * and deterministic testing, never for input received from dashboard clients.
 */
function readCodexUsage({
  timeoutMs = 15000, command, args, cwd, env,
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300000) {
    return Promise.reject(usageError('Invalid Codex timeout', 'CODEX_INVALID_CONFIG'));
  }

  // Windows npm creates a .cmd shim which cannot be launched directly by spawn.
  // Default shell text is fixed: no interpolated parameters or user input.
  const winShim = process.platform === 'win32' && command == null;
  const executable = command ?? (winShim ? 'cmd.exe' : 'codex');
  const argv = args ?? (winShim ? ['/d', '/s', '/c', 'codex app-server'] : ['app-server']);
  if (winShim && args != null) {
    return Promise.reject(usageError('Windows argument override requires an explicit executable', 'CODEX_INVALID_CONFIG'));
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, argv, {
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd,
        env: env ?? process.env,
      });
    } catch {
      reject(usageError('Unable to launch Codex CLI', 'CODEX_SPAWN_FAILED'));
      return;
    }

    let finished = false;
    let state = 'initialize';
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    // Drain stderr, but never store/output raw diagnostic data (may be private).
    child.stderr.resume();
    const timer = setTimeout(() => {
      finish(usageError('Codex usage request timed out', 'CODEX_TIMEOUT'));
    }, timeoutMs);

    function finish(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      // Closing stdin normally terminates app-server; force termination if needed.
      child.stdin.end();
      const forceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(); } catch {}
        }
      }, 200);
      forceTimer.unref();
      child.once('close', () => clearTimeout(forceTimer));
      if (error) reject(error);
      else resolve(result);
    }

    function write(message) {
      if (finished) return;
      try {
        child.stdin.write(JSON.stringify(message) + '\n');
      } catch {
        finish(usageError('Unable to write to Codex app-server', 'CODEX_PIPE_FAILED'));
      }
    }

    child.on('error', () => finish(usageError('Unable to launch Codex CLI; check installation', 'CODEX_SPAWN_FAILED')));
    child.on('close', () => finish(usageError('Codex app-server closed before returning usage', 'CODEX_EARLY_EXIT')));
    child.stdin.on('error', () => finish(usageError('Codex app-server input pipe failed', 'CODEX_PIPE_FAILED')));
    child.stdout.on('error', () => finish(usageError('Codex app-server output pipe failed', 'CODEX_PIPE_FAILED')));
    lines.on('line', line => {
      if (finished || !line.trim()) return;
      let message;
      try { message = JSON.parse(line); }
      catch {
        finish(usageError('Invalid Codex app-server JSON', 'CODEX_INVALID_RESPONSE'));
        return;
      }
      if (!message || typeof message !== 'object') return;
      // Ignore asynchronous notifications. Never grant approvals or answer
      // authentication requests; this collector does not implement those flows.
      if (message.method != null) return;
      const expectedId = state === 'initialize' ? 0 : 1;
      if (message.id !== expectedId) return;
      if (message.error) {
        const unavailable = message.error.data?.reason === 'usageUnavailable';
        finish(usageError(
          unavailable ? 'Codex usage unavailable for this account' :
            'Codex app-server rejected ' + state + ' request',
          unavailable ? 'CODEX_USAGE_UNAVAILABLE' : 'CODEX_RPC_ERROR',
        ));
        return;
      }
      if (!Object.prototype.hasOwnProperty.call(message, 'result')) {
        finish(usageError('Codex app-server omitted result', 'CODEX_INVALID_RESPONSE'));
        return;
      }
      if (state === 'initialize') {
        state = 'usage';
        write({ method: 'initialized', params: {} });
        write({ id: 1, method: 'account/rateLimits/read' });
      } else {
        try {
          finish(null, normalizeCodexUsage(message.result));
        } catch (error) {
          finish(error);
        }
      }
    });
    write({
      id: 0,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'agent_board_usage',
          title: 'Agent Board usage monitor',
          version: '1.0.0',
        },
      },
    });
  });
}

module.exports = { readCodexUsage, normalizeCodexUsage };
