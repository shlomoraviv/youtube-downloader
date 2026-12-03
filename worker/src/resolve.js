/**
 * YouTube refuses this Worker's own address: every player call is answered
 * with "sign in to confirm you're not a bot", whatever client is asked with.
 * A real browser is not refused, because the page runs the player and carries
 * the state YouTube expects. So a browser is opened on the YouTube home page,
 * the player is asked from inside that page, and the bytes are read back in
 * ranges from the same page — the file address is tied to the browser that
 * produced it, so asking for it from here is answered with 403.
 */
import puppeteer from '@cloudflare/puppeteer';

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** The player call the page itself makes, with the Android client. */
function ask(page, id) {
  return page.evaluate(async (videoId) => {
    const visitor = window.ytcfg?.get?.('VISITOR_DATA') ?? '';
    const res = await fetch('/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-youtube-client-name': '3',
        'x-youtube-client-version': '20.10.38',
        ...(visitor ? { 'x-goog-visitor-id': visitor } : {}),
      },
      body: JSON.stringify({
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
      }),
    });
    const body = await res.json().catch(() => null);
    const status = body?.playabilityStatus?.status ?? `http ${res.status}`;
    if (status !== 'OK') return { status, reason: String(body?.playabilityStatus?.reason ?? '') };

    const all = [...(body?.streamingData?.formats ?? []), ...(body?.streamingData?.adaptiveFormats ?? [])];
    const withUrl = all.filter((f) => f.url);
    const shape = (format) => ({
      itag: format.itag,
      label: format.qualityLabel ?? format.audioQuality ?? '',
      mime: String(format.mimeType ?? '').split(';')[0],
      bytes: Number(format.contentLength ?? 0),
      width: Number(format.width ?? 0),
      height: Number(format.height ?? 0),
      url: format.url,
    });
    const plain = withUrl
      .filter((f) => /^video\/mp4/.test(String(f.mimeType)) && f.audioQuality)
      .sort((a, b) => Number(b.height ?? 0) - Number(a.height ?? 0))[0];
    const video = withUrl
      .filter((f) => /^video\/mp4/.test(String(f.mimeType)) && Number(f.height))
      .sort((a, b) => Number(b.height) - Number(a.height))[0];
    const audio = withUrl
      .filter((f) => /^audio\/mp4/.test(String(f.mimeType)))
      .sort((a, b) => Number(b.bitrate) - Number(a.bitrate))[0];
    const details = body?.videoDetails ?? {};
    return {
      status: 'OK',
      title: String(details.title ?? ''),
      author: String(details.author ?? ''),
      seconds: Number(details.lengthSeconds ?? 0),
      thumb: (details.thumbnail?.thumbnails ?? []).at(-1)?.url ?? '',
      files: {
        ...(plain ? { plain: shape(plain) } : {}),
        ...(video ? { video: shape(video) } : {}),
        ...(audio ? { audio: shape(audio) } : {}),
      },
    };
  }, id);
}

/**
 * The free plan allows one new browser every twenty seconds, so the browser
 * that resolved a video is kept and handed to the download that follows, and
 * a rate limited launch waits instead of failing the request.
 */
const kept = new Map();
const sweeps = new Map();

/** Closes a kept browser only after the download that borrowed it has gone quiet. */
function arm(browser, id) {
  clearTimeout(sweeps.get(browser));
  sweeps.set(
    browser,
    setTimeout(() => {
      sweeps.delete(browser);
      kept.delete(id);
      browser.close().catch(() => {});
    }, 110000),
  );
}

/** Called on every chunk, so a long download is never cut off by the idle sweep. */
export function touch(handle) {
  if (handle?.browser) arm(handle.browser);
}

const alive = async (handle) => {
  try {
    await handle.page.evaluate('1');
    return true;
  } catch {
    return false;
  }
};

async function launch(env) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return await puppeteer.launch(env.BROWSER);
    } catch (err) {
      const message = String(err.message ?? err);
      if (!/429|rate limit|time limit/i.test(message) || attempt === 7) throw err;
      await pause(6000);
    }
  }
  throw new Error('the browser could not be opened');
}

/** Opens the home page, which is lighter than a watch page, and asks. */
export async function openPlayer(env, id) {
  if (!env?.BROWSER) return { status: 'no browser binding' };
  const cached = kept.get(id);
  kept.delete(id);
  if (cached && Date.now() - cached.at < 90000 && (await alive(cached.handle))) {
    return { ...cached.answer, browser: cached.handle.browser, page: cached.handle.page };
  }
  if (cached) await closePlayer({ browser: cached.handle.browser });
  let browser = null;
  try {
    browser = await launch(env);
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    await page.goto('https://www.youtube.com/?hl=he&gl=IL', {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await page.waitForFunction(() => Boolean(window.ytcfg), { timeout: 15000 }).catch(() => {});
    await pause(500);
    let answer = await ask(page, id);
    if (answer.status !== 'OK') {
      // the challenge the page solves takes a moment, one more try covers it
      await pause(1500);
      answer = await ask(page, id);
    }
    if (answer.status !== 'OK') {
      await browser.close().catch(() => {});
      return answer;
    }
    kept.set(id, { at: Date.now(), answer, handle: { browser, page } });
    // a kept browser must not outlive the request that needed it
    arm(browser, id);
    return { ...answer, browser, page };
  } catch (err) {
    if (browser) await browser.close().catch(() => {});
    return { status: `browser failed`, reason: String(err.message ?? err) };
  }
}

export const closePlayer = async (handle) => {
  if (!handle?.browser) return;
  clearTimeout(sweeps.get(handle.browser));
  sweeps.delete(handle.browser);
  for (const [id, entry] of kept) {
    if (entry.handle.browser === handle.browser) kept.delete(id);
  }
  await handle.browser.close().catch(() => {});
};

/** A ranged read inside the page, returned as bytes. */
export function readRange(page, url, start, end) {
  return page
    .evaluate(
      async (address, from, to) => {
        const res = await fetch(address, { headers: { range: `bytes=${from}-${to}` } });
        if (!res.ok && res.status !== 206) return `!${res.status}`;
        const bytes = new Uint8Array(await res.arrayBuffer());
        let binary = '';
        for (let at = 0; at < bytes.length; at += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
        }
        return btoa(binary);
      },
      url,
      start,
      end,
    )
    .then((text) => {
      if (text.startsWith('!')) throw new Error(`YouTube השיב ${text.slice(1)}`);
      const binary = atob(text);
      const bytes = new Uint8Array(binary.length);
      for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
      return bytes;
    });
}

/**
 * The real size of a file. The muxed progressive file carries
 * `contentLength: 1` as a placeholder, and its CDN answers a ranged read
 * without a `content-range` header, so the size is read from the header of an
 * unscaled read instead, cancelled as soon as the headers arrive.
 */
export async function sizeOf(page, file) {
  if (file.bytes > 1024) return file.bytes;
  try {
    const answer = await page.evaluate(async (address) => {
      const ranged = await fetch(address, { headers: { range: 'bytes=0-0' } });
      const range = ranged.headers.get('content-range') ?? '';
      await ranged.body?.cancel?.().catch?.(() => {});
      const total = Number(range.split('/')[1]);
      if (Number.isFinite(total) && total > 1) return String(total);

      const whole = await fetch(address);
      const length = whole.headers.get('content-length') ?? '';
      await whole.body?.cancel?.().catch?.(() => {});
      return length;
    }, file.url);
    return Number(answer) || 0;
  } catch {
    return 0;
  }
}
