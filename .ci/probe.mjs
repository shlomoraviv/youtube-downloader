// Temporary probe: can a GitHub runner fetch YouTube bytes with a real browser?
import { chromium } from 'playwright';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const VIDEOS = (process.env.VIDEOS || 'jNQXAC9IVRw,qaP1X-lEtgc').split(',');

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--lang=he-IL'],
});
const ctx = await browser.newContext({
  userAgent: UA,
  locale: 'he-IL',
  viewport: { width: 1280, height: 800 },
});
const page = await ctx.newPage();
page.on('console', (m) => {
  if (m.type() === 'error') console.log('  [page-error]', m.text().slice(0, 160));
});

console.log('goto home');
await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(4000);
console.log('home title:', await page.title());

for (const id of VIDEOS) {
  console.log(`\n===== ${id} =====`);
  await page.goto(`https://www.youtube.com/watch?v=${id}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await page.waitForTimeout(5000);
  console.log('title:', (await page.title()).slice(0, 120));

  const answer = await page.evaluate(async (videoId) => {
    const visitor = window.ytcfg?.get?.('VISITOR_DATA') ?? '';
    const body = {
      context: {
        client: {
          clientName: 'ANDROID',
          clientVersion: '20.10.38',
          androidSdkVersion: 34,
          osName: 'Android',
          osVersion: '14',
          hl: 'he',
          gl: 'IL',
          ...(visitor ? { visitorData: visitor } : {}),
        },
      },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
      playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
    };
    const res = await fetch('/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-youtube-client-name': '3',
        'x-youtube-client-version': '20.10.38',
        ...(visitor ? { 'x-goog-visitor-id': visitor } : {}),
      },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    const status = json?.playabilityStatus?.status ?? 'none';
    const formats = (json?.streamingData?.formats ?? []).map((f) => ({
      itag: f.itag,
      height: f.height,
      mime: String(f.mimeType || '').slice(0, 30),
      size: Number(f.contentLength || 0),
      url: f.url || '',
    }));
    const adaptive = (json?.streamingData?.adaptiveFormats ?? []).length;
    return { http: res.status, status, reason: json?.playabilityStatus?.reason ?? '', formats, adaptive };
  }, id);

  console.log('player http:', answer.http, 'playability:', answer.status, answer.reason.slice(0, 80));
  console.log('muxed formats:', answer.formats.length, '| adaptive:', answer.adaptive);
  for (const f of answer.formats) console.log(`  itag ${f.itag} ${f.height}p ${f.size} bytes`);

  const best = answer.formats.filter((f) => f.url).sort((a, b) => b.size - a.size)[0];
  if (!best) {
    console.log('  no muxed url -> STOP');
    continue;
  }
  console.log(`  reading whole itag ${best.itag} (${(best.size / 1048576).toFixed(1)}MB)`);
  const got = await page.evaluate(async (address) => {
    const started = performance.now();
    const res = await fetch(address);
    if (!res.ok) return { error: `status ${res.status}` };
    const buf = new Uint8Array(await res.arrayBuffer());
    return { length: buf.length, ms: Math.round(performance.now() - started), head: Array.from(buf.slice(4, 12)) };
  }, best.url);
  console.log('  result:', JSON.stringify(got));
}

await browser.close();
