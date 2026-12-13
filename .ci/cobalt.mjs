const ID = process.argv[2] ?? 'jNQXAC9IVRw';
const watch = `https://www.youtube.com/watch?v=${ID}`;

const get = async (url, ms = 15000) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    return { status: res.status, text: await res.text() };
  } catch (err) {
    return { status: 0, text: String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
};

const probeBytes = async (url) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25000);
  try {
    const res = await fetch(url, { headers: { range: 'bytes=0-262143' }, signal: ctl.signal });
    const buf = new Uint8Array(await res.arrayBuffer());
    return `status ${res.status} type=${res.headers.get('content-type')} bytes=${buf.length}`;
  } catch (err) {
    return `ERR ${String(err?.message ?? err).slice(0, 60)}`;
  } finally {
    clearTimeout(timer);
  }
};

const listed = await get('https://instances.cobalt.best/api/instances.json');
let hosts = [];
if (listed.status === 200) {
  try {
    const data = JSON.parse(listed.text);
    const arr = Array.isArray(data) ? data : Object.values(data);
    hosts = arr
      .map((item) => item?.api ?? item?.api_url ?? item?.url)
      .filter((u) => typeof u === 'string' && u.startsWith('http'));
  } catch (err) {
    console.log('cobalt list parse failed', String(err).slice(0, 80));
  }
}
hosts = [...new Set([...hosts, 'https://cobalt-api.kwiatekmiki.com', 'https://api.cobalt.best', 'https://cobalt-backend.canine.tools'])];
console.log(`cobalt candidates: ${hosts.length}`);

for (const host of hosts.slice(0, 25)) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  let res;
  try {
    res = await fetch(host.replace(/\/$/, ''), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ url: watch, videoQuality: '360', downloadMode: 'auto' }),
      signal: ctl.signal,
    });
  } catch (err) {
    console.log(`COBALT ${host} -> ERR ${String(err?.message ?? err).slice(0, 50)}`);
    clearTimeout(timer);
    continue;
  }
  clearTimeout(timer);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  const pick = data?.status === 'tunnel' || data?.status === 'redirect' ? data : null;
  console.log(`COBALT ${host} -> ${res.status} ${text.slice(0, 130).replace(/\s+/g, ' ')}`);
  if (pick?.url) console.log(`   bytes: ${await probeBytes(pick.url)}`);
}
