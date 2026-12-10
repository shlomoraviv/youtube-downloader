// Temporary diagnostic for one video.
import { chromium } from 'playwright';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const ID = process.env.VID || 'jNQXAC9IVRw';

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--disable-blink-features=AutomationControlled'],
});
const ctx = await browser.newContext({ userAgent: UA, locale: 'he-IL', viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();

let captured = null;
page.on('request', (r) => {
  if (!captured && /googlevideo\.com\/videoplayback/.test(r.url())) captured = r.url();
});
page.on('response', async (res) => {
  if (/googlevideo\.com\/videoplayback/.test(res.url())) {
    const h = res.headers();
    console.log(`  [resp] ${res.status()} len=${h['content-length']} range=${h['content-range']} type=${h['content-type']}`);
  }
});

await page.goto(`https://www.youtube.com/watch?v=${ID}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(2500);
for (let i = 0; i < 4 && !captured; i += 1) {
  await page.evaluate(() => {
    const v = document.querySelector('video');
    if (v) { v.muted = true; v.play().catch(() => {}); }
    const b = document.querySelector('.ytp-large-play-button, button.ytp-play-button');
    if (b) b.click();
  });
  await page.waitForTimeout(4000);
}

if (!captured) {
  console.log('no url captured');
} else {
  const u = new URL(captured);
  const keys = [...u.searchParams.keys()];
  console.log('params:', keys.join(','));
  console.log('has pot:', u.searchParams.has('pot'), '| n:', (u.searchParams.get('n') || '').slice(0, 20), '| itag:', u.searchParams.get('itag'));
  console.log('url len:', captured.length);

  const variants = await page.evaluate(async (address) => {
    const tries = [];
    const run = async (label, init) => {
      try {
        const r = await fetch(address, init);
        const buf = await r.arrayBuffer();
        tries.push({ label, status: r.status, len: buf.byteLength });
      } catch (e) {
        tries.push({ label, status: String(e).slice(0, 40), len: 0 });
      }
    };
    await run('plain', undefined);
    await run('range', { headers: { range: 'bytes=0-1048575' } });
    await run('referer', { headers: { referer: 'https://www.youtube.com/watch?v=' + new URL(address).searchParams.get('id'), origin: 'https://www.youtube.com' } });
    await run('both', { headers: { range: 'bytes=0-1048575', referer: location.href, origin: 'https://www.youtube.com' }, credentials: 'include' });
    await run('queryrange', undefined).catch(() => {});
    return tries;
  }, captured);
  for (const v of variants) console.log(`  variant ${v.label}: ${v.status} ${v.len}`);

  const withRange = await page.evaluate(async (address) => {
    const r = await fetch(`${address}&range=0-1048575`);
    const b = await r.arrayBuffer();
    return { status: r.status, len: b.byteLength };
  }, captured);
  console.log('  variant query-range:', JSON.stringify(withRange));
}

await browser.close();
