const B = 'https://video-dl.master-bot.workers.dev';
const ID = process.argv[2] ?? 'jNQXAC9IVRw';
const KIND = process.argv[3] ?? 'plain';

const health = await fetch(`${B}/health`);
console.log('health', health.status, (await health.text()).slice(0, 120));

const infoRes = await fetch(`${B}/api/info?v=${ID}`);
const info = await infoRes.json();
console.log('info', infoRes.status, JSON.stringify(info).slice(0, 700));

const kinds = KIND === 'all' ? Object.keys(info.files ?? {}) : [KIND];
for (const kind of kinds) {
const entry = info?.files?.[kind];
if (!entry?.url) {
  console.log('no url for', kind);
  continue;
}
console.log('---', kind, 'declared bytes:', entry.bytes, 'url:', entry.url);

const started = Date.now();
const res = await fetch(entry.url);
if (!res.ok) {
  console.log('file status', res.status);
  process.exit(0);
}
const chunks = [];
let total = 0;
for await (const chunk of res.body) {
  chunks.push(chunk);
  total += chunk.length;
  if ((chunks.length & 0x3f) === 0) console.log(`  ..${(total / 1048576).toFixed(1)}MB`);
}
const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
console.log('content-length:', res.headers.get('content-length'));
console.log('content-disposition:', res.headers.get('content-disposition'));
console.log(`downloaded ${total} bytes in ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log('first bytes:', buf.subarray(0, 12).toString('hex'), 'tail:', buf.subarray(-8).toString('hex'));
console.log(total === Number(entry.bytes) ? 'SIZE MATCHES' : 'SIZE MISMATCH');
}
