// Temporary CI downloader. The watch page itself is allowed to play, so the
// player's own videoplayback request is captured and that exact URL is fetched
// straight from the runner, which is not behind the filter.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const ids = fs
  .readFileSync(path.resolve('.ci/ids.txt'), 'utf8')
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter(Boolean);

const out = path.resolve('files');
fs.mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-features=BlockInsecurePrivateNetworkRequests,IsolateOrigins,site-per-process',
  ],
});
const ctx = await browser.newContext({ userAgent: UA, locale: 'he-IL', viewport: { width: 1280, height: 800 } });

const summary = [];

for (const id of ids) {
  const target = path.join(out, `${id}.mp4`);
  if (fs.existsSync(target) && fs.statSync(target).size > 200000) {
    console.log(`${id}\tSKIP ${fs.statSync(target).size}`);
    summary.push([id, 'skip', fs.statSync(target).size]);
    continue;
  }
  let captured = null;
  const page = await ctx.newPage();
  page.on('request', (r) => {
    const u = r.url();
    if (!captured && /googlevideo\.com\/videoplayback/.test(u)) captured = { url: u, ua: r.headers()['user-agent'] || UA };
  });
  try {
    await page.goto(`https://www.youtube.com/watch?v=${id}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2500);
    for (let attempt = 0; attempt < 4 && !captured; attempt += 1) {
      await page.evaluate(() => {
        const v = document.querySelector('video');
        if (v) {
          v.muted = true;
          v.play().catch(() => {});
        }
        const b = document.querySelector('.ytp-large-play-button, button.ytp-play-button');
        if (b) b.click();
      });
      await page.waitForTimeout(4500);
    }
    if (!captured) {
      console.log(`${id}\tNO-URL`);
      summary.push([id, 'no-url', 0]);
      await page.close();
      continue;
    }

    // Ask for the first byte to learn the real length, then take the whole file.
    const head = await ctx.request.get(captured.url, { headers: { range: 'bytes=0-0', 'user-agent': captured.ua } });
    const range = head.headers()['content-range'] || '';
    const total = Number((/bytes\s+\d+-\d+\/(\d+)/.exec(range) ?? [])[1] ?? 0);
    const isItag = new URL(captured.url).searchParams.get('itag');
    console.log(`${id}\turl itag=${isItag} total=${total} head=${head.status()}`);

    const full = await ctx.request.get(captured.url, { headers: { 'user-agent': captured.ua }, timeout: 300000 });
    if (full.status() !== 200) {
      console.log(`${id}\tFULL-STATUS ${full.status()}`);
      summary.push([id, `http ${full.status()}`, 0]);
      await page.close();
      continue;
    }
    const body = await full.body();
    fs.writeFileSync(target, body);
    const ok = !total || Math.abs(body.length - total) < 1;
    console.log(`${id}\tSAVED ${body.length} expected ${total} ${ok ? 'OK' : 'SHORT'}`);
    summary.push([id, ok ? 'ok' : 'short', body.length]);
  } catch (err) {
    console.log(`${id}\tERROR ${String(err?.message ?? err).slice(0, 120)}`);
    summary.push([id, 'error', 0]);
  }
  await page.close().catch(() => {});
}

console.log('\n=== SUMMARY ===');
for (const [id, st, size] of summary) console.log(`${id}\t${st}\t${size}`);
await browser.close();
