'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

const SAMPLE_MS = 5 * 60_000;
const RETAIN_MS = 30 * 86400_000;

// Points are [observed time in ms, used %, next reset time in ms or null].
// Never treat the passage of time alone as evidence of a reset.
function changes(points, windowMinutes) {
  const events = [];
  for (let i = 1; i < points.length; i++) {
    const [from, before, scheduled] = points[i - 1];
    const [to, after] = points[i];
    // A schedule rolling forward alone cannot establish a reset.
    if (after >= before) continue;
    const crossed = scheduled != null && from < scheduled && scheduled <= to;
    if (crossed && windowMinutes > 0 && to - from >= windowMinutes * 60_000) {
      // Several quota periods may have elapsed. Do not draw a line at the first deadline.
      events.push({ kind: 'interval', at: to, from, to, before, after });
    } else if (crossed) {
      events.push({ kind: 'scheduled', at: scheduled, from, to, before, after });
    } else if (before - after > 1 || after === 0) {
      // Keep small fluctuations in the raw graph without listing each as a recovery.
      events.push({ kind: 'recovery', at: to, from, to, before, after });
    }
  }
  return events;
}

function validate(series) {
  if (!Array.isArray(series)) throw Error('Invalid usage history');
  return series.map(({provider, id, label, windowMinutes, points}) => {
    if (!['codex','claude','muse'].includes(provider) || typeof id !== 'string' ||
        typeof label !== 'string' || !(windowMinutes === null || Number.isFinite(windowMinutes)) ||
        !Array.isArray(points)) throw Error('Invalid usage series');
    let last = -Infinity;
    for (const point of points) {
      const [time, used, reset] = point;
      if (!Array.isArray(point) || point.length !== 3 || !Number.isSafeInteger(time) || time <= last ||
          !Number.isFinite(used) || used < 0 || used > 100 ||
          !(reset === null || (Number.isSafeInteger(reset) && reset > time))) throw Error('Invalid usage point');
      last = time;
    }
    return {provider, id, label, windowMinutes, points};
  });
}

function record(series, providers, now) {
  const cutoff = now - RETAIN_MS;
  let dirty = false;
  for (const s of series) {
    if (s.points.length && s.points[0][0] < cutoff) {
      s.points = s.points.filter(p => p[0] >= cutoff);
      dirty = true;
    }
  }
  for (const p of providers) {
    const time = Date.parse(p.observedAt);
    if (p.status !== 'ok' || !Number.isFinite(time) || time < cutoff || time > now + 60_000) continue;
    for (const {id, label, windowMinutes, usedPercent, resetsAt, expired} of p.limits) {
      const reset = resetsAt ? Date.parse(resetsAt) : null;
      if (expired || (reset !== null && reset <= time)) continue;
      let s = series.find(x => x.provider === p.provider && x.id === id && x.windowMinutes === windowMinutes);
      if (!s) {
        s = {provider: p.provider, id, label, windowMinutes, points: []};
        series.push(s);
      }
      const last = s.points.at(-1);
      if (last && (time <= last[0] ||
          (time - last[0] < SAMPLE_MS && last[1] === usedPercent && last[2] === reset))) continue;
      s.label = label;
      s.points.push([time, usedPercent, reset]);
      dirty = true;
    }
  }
  return dirty;
}

// Only the listening viewer writes. Serialize timer and concurrent UI/MCP reads.
function createHistory(dataDir) {
  const dir = path.join(dataDir, 'usage');
  const file = path.join(dir, 'history.json');
  let series, pending = Promise.resolve();
  async function update(snapshot, includeHistory) {
    if (!series) {
      try { series = validate(JSON.parse(await fs.readFile(file, 'utf8'))); }
      catch (e) {
        if (e.code !== 'ENOENT') throw e; // do not overwrite a damaged file
        series = [];
      }
    }
    if (record(series, snapshot.providers, Date.parse(snapshot.observedAt))) {
      series = series.filter(s => s.points.length);
      const tmp = file + '.' + process.pid + '.tmp';
      try {
        await fs.mkdir(dir, {recursive: true});
        await fs.writeFile(tmp, JSON.stringify(series), {mode: 0o600});
        await fs.rename(tmp, file);
      } catch (e) {
        series = undefined;
        await fs.unlink(tmp).catch(() => {});
        throw e;
      }
    }
    return includeHistory ? series.map(s => ({...s, points: s.points.slice(), events: changes(s.points, s.windowMinutes)})) : undefined;
  }
  return (snapshot, includeHistory = false) => {
    const job = pending.then(() => update(snapshot, includeHistory));
    pending = job.catch(() => {});
    return job;
  };
}

module.exports = { createHistory, changes, SAMPLE_MS };
