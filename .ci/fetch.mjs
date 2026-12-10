// Temporary CI downloader. The player's own videoplayback URL only answers the
// browser that produced it, so the bytes are read inside the page and pulled
// out a couple of megabytes at a time. The runner is not behind the filter, so
// the whole file arrives at full speed instead of the first two megabytes.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const SLICE = 2 * 1024 * 1024;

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
  ],
});
const ctx = await browser.newContext({ userAgent: UA, locale: 'he-IL', viewport: { width: 1280, height: 800 } });
const summary = [];

/** Read the whole media URL inside the page, then pull it out in slices. */
async function readInPage(page, url) {
  const meta = await page.evaluate(async (address) => {
    const res = await fetch(address).catch((e) => ({ ok: false, status: String(e) }));
    if (!res.ok) return { status: res.status ?? 0, len: 0 };
    const buf = new Uint8Array(await res.arrayBuffer());
    window.__buf = buf;
    return { status: res.status, len: buf.length };
  }, url);
  if (!meta.len) return { error: `fetch ${meta.status}` };

  const parts = [];
  for (let at = 0; at < meta.len; at += SLICE) {
    const to = Math.min(at + SLICE, meta.len);
    const b64 = await page.evaluate(
      ([f, t]) => {
        const view = window.__buf.subarray(f, t);
        let binary = '';
        for (let i = 0; i < view.length; i += 0x8000) {
          binary += String.fromCharCode.apply(null, view.subarray(i, i + 0x8000));
        }
        return btoa(binary);
      },
      [at, to],
    );
    parts.push(Buffer.from(b64, 'base64'));
  }
  await page.evaluate(() => {
    window.__buf = null;
  });
  return { body: Buffer.concat(parts) };
}

for (const id of ids) {
  const target = path.join(out, `${id}.mp4`);
  if (fs.existsSync(target) && fs.statSync(target).size > 200000) {
    console.log(`${id}\tSKIP ${fs.statSync(target).size}`);
    summary.push([id, 'skip', fs.statSync(target).size]);
    continue;
  }
  let done = false;
  for (let attempt = 0; attempt < 3 && !done; attempt += 1) {
    let captured = null;
    const page = await ctx.newPage();
    page.on('request', (r) => {
      const u = r.url();
      if (!captured && /googlevideo\.com\/videoplayback/.test(u)) captured = u;
    });
    try {
      await page.goto(`https://www.youtube.com/watch?v=${id}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(2500);
      for (let click = 0; click < 4 && !captured; click += 1) {
        await page.evaluate(() => {
          const v = document.querySelector('video');
          if (v) {
            v.muted = true;
            v.play().catch(() => {});
          }
          const b = document.querySelector('.ytp-large-play-button, button.ytp-play-button');
          if (b) b.click();
        });
        await page.waitForTimeout(4000);
      }
      if (!captured) {
        console.log(`${id}\tNO-URL (attempt ${attempt + 1})`);
      } else {
        const itag = new URL(captured).searchParams.get('itag');
        const got = await readInPage(page, captured);
        if (got.error) {
          console.log(`${id}\tREAD-FAIL ${got.error} itag=${itag} (attempt ${attempt + 1})`);
        } else {
          fs.writeFileSync(target, got.body);
          console.log(`${id}\tSAVED itag=${itag} bytes=${got.body.length}`);
          summary.push([id, 'ok', got.body.length]);
          done = true;
        }
      }
    } catch (err) {
      console.log(`${id}\tERROR ${String(err?.message ?? err).slice(0, 100)}`);
    }
    await page.close().catch(() => {});
  }
  if (!done) summary.push([id, 'failed', 0]);
}

console.log('\n=== SUMMARY ===');
for (const [id, st, size] of summary) console.log(`${id}\t${st}\t${size}`);
await browser.close();
