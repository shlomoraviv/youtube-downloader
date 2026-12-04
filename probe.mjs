import puppeteer from 'puppeteer';

const ID = 'aqz-KE-bpKQ';
const out = {};

const browser = await puppeteer.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

const page = await browser.newPage();
await page.setUserAgent(
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
);

// 1. The real watch page, as a person would open it.
try {
  const res = await page.goto(`https://www.youtube.com/watch?v=${ID}&hl=he&gl=IL`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  out.watchHttp = res?.status();
  await page.waitForFunction(() => Boolean(window.ytInitialPlayerResponse), { timeout: 30000 }).catch(() => {});
  out.page = await page.evaluate(() => {
    const p = window.ytInitialPlayerResponse;
    const list = p?.streamingData?.formats ?? [];
    return {
      status: p?.playabilityStatus?.status ?? '',
      reason: String(p?.playabilityStatus?.reason ?? '').slice(0, 80),
      progressive: list.length,
      adaptive: (p?.streamingData?.adaptiveFormats ?? []).length,
      muxedUrl: list[0]?.url ? 'yes' : 'no',
      itags: list.map((f) => f.itag).slice(0, 5),
    };
  });
  out.muxedUrl = await page.evaluate(() => window.ytInitialPlayerResponse?.streamingData?.formats?.[0]?.url ?? '');
} catch (err) {
  out.page = { error: String(err.message ?? err).slice(0, 120) };
}

// 2. Reading the bytes from inside the same page, where the address was minted.
if (out.muxedUrl) {
  try {
    out.media = await page.evaluate(async (url) => {
      const res = await fetch(url, { headers: { range: 'bytes=0-65535' } });
      const bytes = new Uint8Array(await res.arrayBuffer());
      return {
        http: res.status,
        range: res.headers.get('content-range'),
        got: bytes.length,
        head: String.fromCharCode(...bytes.slice(4, 8)),
      };
    }, out.muxedUrl);
  } catch (err) {
    out.media = { error: String(err.message ?? err).slice(0, 120) };
  }
}

// 3. A player call from inside the page, claiming to be the Android app.
try {
  out.api = await page.evaluate(async (videoId) => {
    const r = await fetch('/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-youtube-client-name': '3', 'x-youtube-client-version': '20.10.38' },
      body: JSON.stringify({
        context: { client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 34, osName: 'Android', osVersion: '14', hl: 'he', gl: 'IL' } },
        videoId, contentCheckOk: true, racyCheckOk: true,
      }),
    });
    const j = await r.json();
    return {
      http: r.status,
      status: j?.playabilityStatus?.status ?? '',
      progressive: (j?.streamingData?.formats ?? []).length,
    };
  }, ID);
} catch (err) {
  out.api = { error: String(err.message ?? err).slice(0, 120) };
}

delete out.muxedUrl;
console.log(JSON.stringify(out, null, 1));
await browser.close();
