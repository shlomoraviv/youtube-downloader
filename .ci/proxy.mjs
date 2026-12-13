const ID = process.argv[2] ?? 'jNQXAC9IVRw';

const invidious = [
  'https://yewtu.be',
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://invidious.f5.si',
  'https://inv.tux.pizza',
  'https://invidious.privacyredirect.com',
  'https://yt.artemislena.eu',
  'https://invidious.jing.rocks',
  'https://id.420129.xyz',
  'https://invidious.reallyaweso.me',
  'https://iv.melmac.space',
  'https://invidious.dhusch.de',
];

const piped = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://api.piped.private.coffee',
  'https://pipedapi.reallyaweso.me',
  'https://pipedapi.leptons.xyz',
  'https://pipedapi.drgns.space',
];

const get = async (url, opts = {}, ms = 20000) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { ...opts, signal: ctl.signal, redirect: 'follow' });
    const text = await res.text();
    return { status: res.status, text };
  } catch (err) {
    return { status: 0, text: String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
};

/** Try to really read bytes from a stream address. */
const probeBytes = async (url) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25000);
  try {
    const res = await fetch(url, { headers: { range: 'bytes=0-262143' }, signal: ctl.signal });
    if (!res.ok && res.status !== 206) return `status ${res.status}`;
    const buf = new Uint8Array(await res.arrayBuffer());
    return `status ${res.status} bytes=${buf.length} head=${Array.from(buf.subarray(0, 4)).map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  } catch (err) {
    return `ERR ${String(err?.message ?? err).slice(0, 60)}`;
  } finally {
    clearTimeout(timer);
  }
};

for (const base of invidious) {
  const r = await get(`${base}/api/v1/videos/${ID}?fields=title,lengthSeconds,formatStreams`);
  if (r.status !== 200) {
    console.log(`INV ${base} -> ${r.status} ${r.text.slice(0, 90).replace(/\s+/g, ' ')}`);
    continue;
  }
  let data = null;
  try {
    data = JSON.parse(r.text);
  } catch {
    console.log(`INV ${base} -> 200 but not json`);
    continue;
  }
  const streams = data.formatStreams ?? [];
  const pick = streams.find((s) => s.itag === '18') ?? streams[0];
  console.log(`INV ${base} -> OK title="${String(data.title).slice(0, 40)}" len=${data.lengthSeconds} streams=${streams.length}`);
  if (pick?.url) {
    console.log(`   itag=${pick.itag} ${pick.resolution ?? ''} url=${pick.url.slice(0, 110)}`);
    console.log(`   bytes: ${await probeBytes(pick.url)}`);
  }
}

for (const base of piped) {
  const r = await get(`${base}/streams/${ID}`);
  if (r.status !== 200) {
    console.log(`PIPED ${base} -> ${r.status} ${r.text.slice(0, 90).replace(/\s+/g, ' ')}`);
    continue;
  }
  let data = null;
  try {
    data = JSON.parse(r.text);
  } catch {
    console.log(`PIPED ${base} -> 200 but not json`);
    continue;
  }
  const streams = data.videoStreams ?? [];
  const pick = streams.find((s) => s.quality === '360p') ?? streams[0];
  console.log(`PIPED ${base} -> OK title="${String(data.title).slice(0, 40)}" len=${data.duration} streams=${streams.length}`);
  if (pick?.url) {
    console.log(`   q=${pick.quality} url=${pick.url.slice(0, 110)}`);
    console.log(`   bytes: ${await probeBytes(pick.url)}`);
  }
}
