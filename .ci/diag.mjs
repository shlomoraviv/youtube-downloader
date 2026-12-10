// Temporary diagnostic: why 403, and can the bytes come through a <video> element?
import { chromium } from 'playwright';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const ID = process.env.VID || 'qaP1X-lEtgc';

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
  const u = res.url();
  if (/googlevideo\.com\/videoplayback/.test(u)) {
    const h = res.headers();
    console.log(`  [resp] ${res.status()} len=${h['content-length']} range=${h['content-range']} itag=${new URL(u).searchParams.get('itag')}`);
  }
});

await page.goto(`https://www.youtube.com/watch?v=${ID}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(3000);
for (let i = 0; i < 10 && !captured; i += 1) {
  await page.evaluate(() => {
    const v = document.querySelector('video');
    if (v) { v.muted = true; v.play().catch(() => {}); }
    const b = document.querySelector('.ytp-large-play-button, button.ytp-play-button');
    if (b) b.click();
  });
  await page.waitForTimeout(3000);
  if (!captured) console.log(`  waiting ${i}`);
}

if (!captured) {
  console.log('no url captured');
} else {
  const u = new URL(captured);
  console.log('params:', [...u.searchParams.keys()].join(','));
  console.log('pot:', (u.searchParams.get('pot') || 'none').slice(0, 24), '| n:', (u.searchParams.get('n') || 'none').slice(0, 12));

  const detail = await page.evaluate(async (address) => {
    const out = [];
    const grab = async (label, init) => {
      try {
        const r = await fetch(address, init);
        let body = '';
        if (!r.ok) body = (await r.text()).slice(0, 400);
        else body = `bytes ${(await r.arrayBuffer()).byteLength}`;
        out.push({ label, status: r.status, body });
      } catch (e) {
        out.push({ label, status: 'throw', body: String(e).slice(0, 120) });
      }
    };
    await grab('plain');
    await grab('range0', { headers: { range: 'bytes=0-1048575' } });
    return out;
  }, captured);
  for (const d of detail) console.log(`  [${d.label}] ${d.status} :: ${d.body.replace(/\s+/g, ' ').slice(0, 300)}`);

  // Can a plain <video> element pull it inside the page?
  const viaVideo = await page.evaluate(async (address) => {
    const v = document.createElement('video');
    v.src = address;
    v.muted = true;
    document.body.appendChild(v);
    const state = await new Promise((done) => {
      const t = setTimeout(() => done({ event: 'timeout', dur: v.duration, ready: v.readyState, err: v.error?.code }), 12000);
      v.addEventListener('loadedmetadata', () => {
        clearTimeout(t);
        done({ event: 'loadedmetadata', dur: v.duration, ready: v.readyState, err: v.error?.code });
      });
    });
    return state;
  }, captured);
  console.log('  [video element]', JSON.stringify(viaVideo));
}

await browser.close();
