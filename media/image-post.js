'use strict';
const fs = require('node:fs/promises');
const { MAX_BYTES, imageType, validRoom } = require('./room-images');

async function imagePost(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BYTES + 128 * 1024) throw Error('画像は合計12MBまでです');
    chunks.push(chunk);
  }
  const form = await new Response(Buffer.concat(chunks), {
    headers:{'Content-Type':req.headers['content-type']}
  }).formData();
  const room = form.get('room'), message = form.get('message');
  const files = form.getAll('images');
  if (!validRoom(room) || typeof message !== 'string' || !files.length || files.length > 4 ||
      files.some(f=>typeof f === 'string') || files.reduce((n,f)=>n+f.size,0) > MAX_BYTES) {
    throw Error('画像は4枚、合計12MBまでです');
  }
  const images = [];
  for (const file of files) {
    const bytes = Buffer.from(await file.arrayBuffer());
    if (!imageType(bytes)) throw Error('PNG・JPEG・GIF・WebPを選択してください');
    images.push(bytes);
  }
  return { room, message:message.trim(), images };
}

async function sendImages({room, message, images}, store, send) {
  const saved = [];
  try {
    for (const bytes of images) saved.push(await store.save(room,bytes));
    const lines = saved.map(img=>'画像: ' + img.path);
    return await send({
      message: [message, ...lines].filter(Boolean).join('\n'),
      metadata: {images:saved}
    });
  } catch (e) {
    await Promise.allSettled(saved.map(img=>fs.unlink(img.path)));
    throw e;
  }
}

module.exports = { imagePost, sendImages };
