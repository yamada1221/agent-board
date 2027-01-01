'use strict';
const { timestamp } = require('./openai-resets');
const endpoint = 'https://codex-reset.com/api/feed';
const minute = 60000, day = 1440 * minute;
const pacific = new Intl.DateTimeFormat('sv-SE', {timeZone:'America/Los_Angeles',dateStyle:'short'});
const weekday = 'sunday monday tuesday wednesday thursday friday saturday'.split(' ');
const dateText = ms => new Date(ms).toLocaleDateString('en-US', {
  timeZone:'UTC', month:'long',day:'numeric',year:'numeric'
});

// Interpret relative days from the post, never from the time of the poll.
function schedule(text, posted) {
  const relative = text.match(/\b(today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i)?.[1].toLowerCase();
  const clock = text.match(/\b(?:(by|before|at) )?(\d{1,2}(?::\d\d)? *(?:am|pm)? *(?:P[SD]?T|UTC|GMT))\b/i);
  const deadline = /^(by|before)$/i.test(clock?.[1]);
  const absolute = timestamp(text,posted);
  if (Number.isFinite(absolute)) return {at:absolute,deadline};
  if (!relative && !clock) return null;
  const utc = /(?:UTC|GMT)$/i.test(clock?.[2]);
  const base = Date.parse(utc ? new Date(posted).toISOString().slice(0,10) : pacific.format(posted));
  const target = weekday.indexOf(relative);
  const days = target >= 0 ? (target - new Date(base).getUTCDay() + 7) % 7 : relative === 'tomorrow' ? 1 : 0;
  const date = base + days * day;
  if (clock) return {at:timestamp(dateText(date)+' at '+clock[2],posted),deadline};
  return {
    dayLabel:new Date(date).toLocaleDateString('ja-JP',{timeZone:'UTC',month:'numeric',day:'numeric',weekday:'short'}),
    expires:timestamp(dateText(date + day)+' at 00:00 PT',posted)
  };
}

function fromFeed(feed, now) {
  const age = now - Date.parse(feed?.fetched_at);
  if (feed?.profile?.handle !== 'thsottiaux' || feed.source_scope !== 'timeline' ||
      feed.stale !== false || !(age >= -5*minute && age <= 60*minute) || !Array.isArray(feed.tweets)) return null;
  const posts = feed.tweets.filter(p => typeof p?.id === 'string' && /^\d{15,20}$/.test(p.id) &&
    p.url === 'https://x.com/thsottiaux/status/'+p.id && typeof p.text === 'string' &&
    Date.parse(p.at) <= now && Date.parse(p.at) > now - 8*day);
  for (const post of posts.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))) {
    const text = post.text.replace(/’/g,"'").replace(/\s+/g,' ').trim();
    if (text.length > 1000 || !/\bresets?\b/i.test(text) ||
        /^(?:RT @)|\b(?:passwords?|device|factory|banked|credits?|your own|every|weekly|usually|maybe|might|could|if)\b/i.test(text)) continue;
    if (/\b(?:cancel\w*|postpon\w*|won't|no more|no reset|not going to|delayed)\b/i.test(text)) return null;
    const future = /\b(?:(?:i|we)(?:'ll| will) (?:do |ship )?(?:\w+ ){0,4}reset|reset (?:is )?(?:land(?:s|ing)?|coming|will|tomorrow|today|on|by|at|before)|(?:ship|do) a reset|tomorrow there is another one)\b|\btomorrow *= *reset\b/i;
    if (future.test(text) && !text.includes('?')) {
      const posted = Date.parse(post.at);
      const timing = schedule(text,posted);
      if (!timing) continue;
      const end = timing.expires ?? timing.at;
      if (!(end > now && end <= posted + 90*day)) return null;
      return {...timing,source:'tibo',detail:text,url:post.url};
    }
    if (/\b(?:have reset|just reset|enjoy a (?:full )?(?:usage )?reset|reset (?:has )?(?:landed|shipped|done|completed)|reset is live)\b/i.test(text)) return null;
  }
  return null;
}

async function readFeed() {
  const res = await fetch(endpoint,{redirect:'error',signal:AbortSignal.timeout(10000)});
  if (!res.ok) throw Error('Feed unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > 2000000) throw Error('Oversized feed');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createTiboMonitor(read = readFeed, now = Date.now) {
  let next = 0, pending, notice;
  function refresh() {
    if (pending || now() < next) return pending;
    next = now() + 15*minute;
    pending = Promise.resolve().then(read).then(feed => {notice = fromFeed(feed,now());})
      .catch(() => {notice = null;}).finally(() => {pending = null;});
    return pending;
  }
  return {refresh,current:()=> (notice?.expires ?? notice?.at) > now() ? notice : null};
}
module.exports = {createTiboMonitor,fromFeed};
