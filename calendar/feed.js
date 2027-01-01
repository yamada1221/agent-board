'use strict';

const LIMIT = 8 * 1024 * 1024;

function destination(value, base) {
  // Only the configured webcal URI is upgraded. Redirects must already use TLS.
  const url = new URL(base ? value : value.replace(/^webcal:\/\//i,'https://'), base);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !/^(?:[a-z0-9-]+\.)*icloud\.com$/i.test(url.hostname)) throw Error('source');
  return url;
}

async function download(source, request = fetch, signal = AbortSignal.timeout(20000)) {
  const urls = [];
  try {
    let url = destination(source);
    for (let hop = 0; hop <= 5; hop++) {
      urls.push(url);
      const res = await request(url, {signal, redirect:'manual', credentials:'omit'});
      if ([301,302,303,307,308].includes(res.status)) {
        await res.body?.cancel();
        const location = res.headers.get('location');
        if (!location) break;
        url = destination(location, url);
        continue;
      }
      if (res.status !== 200 || Number(res.headers.get('content-length')) > LIMIT) {
        await res.body?.cancel();
        break;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > LIMIT) throw Error('size');
        chunks.push(chunk);
      }
      const text = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)).trim();
      return {text,urls};
    }
  } catch { /* Never propagate an HTTP exception, redirect target or response. */ }
  throw Error('download');
}

function title(summary, urls) {
  const s = String(summary?.val ?? summary ?? '')
    .replace(/[\u200b-\u200f\ufeff]/g,'')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,' ')
    .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|(?:[\w-]+\.)*icloud\.com\/)\S*/gi,'')
    .replace(/@/g,'＠').replace(/\s+/g,' ').trim();
  // Also suppress a subscription identifier copied without its URL.
  for (const url of urls) {
    const parts = [...url.pathname.split('/'), ...url.searchParams.values()];
    if (parts.some(p=>p.length>=12 && (s.includes(p) || s.includes(decodeURIComponent(p))))) return '（非表示）';
  }
  return s || '（無題）';
}

const DAY = 86400000;
function jst(ms) {
  return new Date(ms + 9*3600000).toISOString().slice(0,16).replace('T',' ');
}
const date = ms => jst(ms).slice(0,10);

function schedule({text,urls=[]}, now, days) {
  // A transport error, an HTML page or a truncated feed must never clear the board.
  if (!/^BEGIN:VCALENDAR\r?\n/i.test(text) || !/\nEND:VCALENDAR$/i.test(text) ||
      !/^VERSION:2\.0\r?$/mi.test(text) || /^METHOD:CANCEL\r?$/mi.test(text)) throw Error('format');
  const stack = [];
  let eventCount = 0;
  for (const [,kind,name] of text.matchAll(/^(BEGIN|END):([A-Z0-9-]+)\r?$/gmi)) {
    const part = name.toUpperCase();
    if (kind.toUpperCase()==='BEGIN') {
      if (part==='VEVENT') eventCount++;
      stack.push(part);
    } else if (stack.pop()!==part) throw Error('format');
  }
  if (stack.length) throw Error('format');

  const ical = require('node-ical');
  const data = ical.sync.parseICS(text);
  const events = Object.values(data).filter(e=>e?.type==='VEVENT');
  if (!data.vcalendar || (eventCount && !events.length)) throw Error('format');
  const from = Date.parse(date(now)+'T00:00:00+09:00');
  const until = from + days*DAY;
  const range = {from:new Date(from),to:new Date(until-1),expandOngoing:true};
  const rows = [];
  let length = 0;
  for (const event of events) {
    if (String(event.status).toUpperCase()==='CANCELLED') continue;
    if (!Number.isFinite(+event.start)) throw Error('date');
    for (const item of ical.expandRecurringEvent(event,range)) {
      if (String(item.event.status).toUpperCase()==='CANCELLED') continue;
      const start = +item.start, end = +item.end;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end<start) throw Error('date');
      if (start>=until || (start<from && end<=from)) continue;
      let when;
      if (item.isFullDay) {
        // RFC 5545 DATE DTEND is exclusive.
        const last = date(Math.max(start,end-1));
        when = date(start)+(last===date(start)?'':' 〜 '+last)+' 終日';
      } else {
        when = jst(start);
        if (end>start) when += ' 〜 '+(date(start)===date(end)?jst(end).slice(11):jst(end));
      }
      const line = when+'　'+title(item.summary,urls);
      length += Array.from(line).length + 1;
      if (length>10000) throw Error('too long');
      rows.push({start,line});
    }
  }
  rows.sort((a,b)=>a.start-b.start || a.line.localeCompare(b.line,'ja'));
  const body = rows.map(r=>r.line).join('\n') || '予定なし';
  const period = date(from)+' 〜 '+date(until-1);
  return {period, fetched:jst(now), body};
}

// The child receives no URL on its command line and returns only the display data.
if (require.main===module) {
  process.once('message', async ({url,days})=>{
    try {
      const feed = await download(url);
      process.send(schedule(feed,Date.now(),days));
    } catch { process.send(null); }
  });
}
module.exports = {download, schedule, destination};
