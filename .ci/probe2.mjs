// Temporary probe 2: capture real media requests + try WEB/embedded player calls.
import { chromium } from 'playwright';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const ID = process.env.VID || 'jNQXAC9IVRw';

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--autoplay-policy=no-user-gesture-required'],
});
const ctx = await browser.newContext({ userAgent: UA, locale: 'he-IL', viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();

const media = [];
page.on('request', (r) => {
  const u = r.url();
  if (/googlevideo\.com\/videoplayback/.test(u)) {
    const range = r.headers()['range'] || '-';
    media.push({ itag: new URL(u).searchParams.get('itag'), len: new URL(u).searchParams.get('clen'), range });
  }
});

const report = (tag, list) => {
  console.log(`  [${tag}] media requests: ${list.length}`);
  for (const m of list.slice(0, 6)) console.log(`    itag ${m.itag} clen ${m.len} range ${m.range}`);
};

await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(3000);

// A) watch page, press play
console.log('\n--- A: watch page + play ---');
media.length = 0;
await page.goto(`https://www.youtube.com/watch?v=${ID}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(3000);
for (let attempt = 0; attempt < 3; attempt += 1) {
  await page.evaluate(() => {
    const v = document.querySelector('video');
    if (v) {
      v.muted = true;
      v.play().catch(() => {});
    }
    const b = document.querySelector('.ytp-large-play-button, button.ytp-play-button');
    if (b) b.click();
  });
  await page.waitForTimeout(6000);
  const state = await page.evaluate(() => {
    const v = document.querySelector('video');
    return { has: !!v, ready: v?.readyState ?? -1, dur: Math.round(v?.duration ?? 0), t: Math.round(v?.currentTime ?? 0) };
  });
  console.log(`  attempt ${attempt}:`, JSON.stringify(state));
  if (media.length) break;
}
report('watch', media);

// B) WEB player call with the page's own context
console.log('\n--- B: WEB player call ---');
const web = await page.evaluate(async (videoId) => {
  const cfg = window.ytcfg;
  const context = cfg?.get?.('INNERTUBE_CONTEXT') ?? null;
  const version = String(cfg?.get?.('INNERTUBE_CLIENT_VERSION') ?? '');
  const key = String(cfg?.get?.('INNERTUBE_API_KEY') ?? '');
  const sts = Number(cfg?.get?.('STS') ?? 0) || null;
  if (!context || !key) return { error: 'no ytcfg' };
  const body = {
    context,
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
    playbackContext: { contentPlaybackContext: { signatureTimestamp: sts, html5Preference: 'HTML5_PREF_WANTS' } },
  };
  const res = await fetch(`/youtubei/v1/player?key=${key}&prettyPrint=false`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-youtube-client-name': '1', 'x-youtube-client-version': version },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  const st = json?.playabilityStatus?.status ?? 'none';
  const fmts = (json?.streamingData?.formats ?? []).map((f) => ({
    itag: f.itag, h: f.height, size: Number(f.contentLength || 0), url: !!f.url, cipher: !!f.signatureCipher,
  }));
  return { http: res.status, st, reason: (json?.playabilityStatus?.reason ?? '').slice(0, 60), fmts };
}, ID);
console.log('  ', JSON.stringify(web).slice(0, 500));

// C) embedded page
console.log('\n--- C: embed page + play ---');
media.length = 0;
await page.goto(`https://www.youtube.com/embed/${ID}?autoplay=1`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(3000);
await page.evaluate(() => {
  const v = document.querySelector('video');
  if (v) { v.muted = true; v.play().catch(() => {}); }
  const b = document.querySelector('.ytp-large-play-button');
  if (b) b.click();
});
await page.waitForTimeout(8000);
report('embed', media);

await browser.close();
