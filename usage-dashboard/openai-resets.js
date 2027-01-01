'use strict';

const SOURCES = [
  'https://learn.chatgpt.com/docs/changelog',
  'https://help.openai.com/en/articles/6825453-chatgpt-release-notes',
];
const HOUR = 3600000;
const months = 'january february march april may june july august september october november december'.split(' ');

function timestamp(line, now) {
  const iso = line.match(/\b(\d{4}-\d\d-\d\d)T(\d\d):(\d\d)(?::\d\d)?(?:Z|[+-]\d\d:\d\d)\b/i);
  if (iso) {
    const ms = Date.parse(iso[0]);
    if (Number.isFinite(ms) && +iso[2] < 24 && new Date(iso[1]).toISOString().startsWith(iso[1])) return ms;
    return NaN;
  }
  const m = line.match(/\b([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?,? (?:at )?(\d{1,2})(?::(\d\d))? *(am|pm)? *\(?((?:P|E)(?:S|D)?T|UTC|GMT|JST)\b/i);
  if (!m) return NaN;
  const [, month, day, year, hour, minute = '0', period, zone] = m;
  const index = months.findIndex(x => x === month.toLowerCase() || x.slice(0,3) === month.toLowerCase());
  if (index < 0 || +minute > 59 || (period ? +hour < 1 || +hour > 12 : +hour > 23)) return NaN;
  const h = period ? +hour % 12 + (/pm/i.test(period) ? 12 : 0) : +hour;
  const tz = zone.toUpperCase();
  const offset = {UTC:0,GMT:0,JST:9,PST:-8,PDT:-7,EST:-5,EDT:-4}[tz];
  const y = year ? +year : new Date(now).getUTCFullYear();
  const local = Date.UTC(y,index,+day,h,+minute);
  if (new Date(local).getUTCMonth() !== index) return NaN;
  let ms = local - offset * HOUR;
  if (tz === 'PT' || tz === 'ET') {
    const timeZone = tz === 'PT' ? 'America/Los_Angeles' : 'America/New_York';
    const clock = new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',hourCycle:'h23'});
    const candidates = (tz === 'PT' ? [7,8] : [4,5]).map(n => local + n * HOUR)
      .filter(t => +clock.format(t) === h);
    if (candidates.length !== 1) return NaN;
    ms = candidates[0];
  }
  // Never roll a past yearless announcement forward to next year.
  return ms;
}

const withdrawn = Symbol("withdrawn");
function parseNotice(html, now) {
  const lines = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,' ')
    .replace(/<\/?(?:p|li|div|br|h[1-6])\b[^>]*>/gi,'\n').replace(/<[^>]*>/g,'')
    .replace(/&nbsp;|&#160;/gi,' ').replace(/&#39;|&apos;|’/g,"'").replace(/&amp;/g,'&')
    .split(/\n+/).map(x => x.trim().replace(/\s+/g,' '));
  for (const line of lines) {
    if (line.length > 600 || !/\b(?:Codex|ChatGPT)\b/i.test(line) ||
        !/\b(?:usage|rate|message|weekly|5[- ]hour|five[- ]hour)[ -]limits?\b/i.test(line)) continue;
    if (/\breset\w*\b/i.test(line) && /cancel|postpon|no longer|won't|delay/i.test(line)) return withdrawn;
    if (/\b(?:cancel\w*|postpon\w*|delay\w*|no longer|won't|not|every|daily|recurring|normally|regular(?:ly)?|as usual|your next|each week|everyday|banked|credits?|referral|manually|typically|usually|may(?! +[0-9])|might|could|example)\b/i.test(line)) {
      continue;
    }
    if (!/\b(?:will (?:be )?reset|will be resetting|we'll reset|we(?: are|'re) resetting|scheduled to (?:be )?reset)\b/i.test(line)) continue;
    const at = timestamp(line,now);
    if (at > now && at - now <= 90 * 24 * HOUR) return {at, detail:line};
  }
  return null;
}

async function download(url) {
  const response = await fetch(url,{signal:AbortSignal.timeout(10000),headers:{'Accept-Language':'en'}});
  if (!response.ok || !/^(learn\.chatgpt\.com|help\.openai\.com)$/.test(new URL(response.url).hostname)) throw Error('Source unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 12000000) throw Error('Source too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function createResetMonitor(read = download, now = Date.now) {
  let next = 0, pending, notice;
  function refresh() {
    if (pending || now() < next) return pending;
    next = now() + HOUR;
    pending = Promise.allSettled(SOURCES.map(async url => {
      const match = parseNotice(await read(url),now());
      if (match === withdrawn) return withdrawn;
      return match && {...match,url};
    })).then(results => {
      const found = results.map(r => r.value).filter(Boolean);
      notice = !found.includes(withdrawn) && found.length && found.every(n => n.at === found[0].at) ? found[0] : null;
      if (results.some(r => r.status === 'rejected')) next = now() + HOUR / 4;
    }).finally(() => { pending = null; });
    return pending;
  }
  return {refresh, current: () => notice?.at > now() ? notice : null};
}

module.exports = {createResetMonitor, parseNotice, timestamp};
