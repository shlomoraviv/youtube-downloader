/**
 * YouTube refuses this Worker's own address: every player call is answered
 * with "sign in to confirm you're not a bot", whatever client is asked with.
 * A real browser is not refused, because the page runs the player and carries
 * the state YouTube expects. So a browser is opened on the YouTube home page,
 * the player is asked from inside that page, and the bytes are read back in
 * ranges from the same page — the file address is tied to the browser that
 * produced it, so asking for it from here is answered with 403.
 *
 * Two things make the wait bearable. The free plan allows one *new* browser
 * every twenty seconds, so opening a second one straight after the first means
 * sitting out that limit; the browser that resolved a video is therefore kept
 * alive (`keep_alive`) and the download reconnects to that same session by id
 * instead of launching anything. Chunks are then read several at a time, since
 * each one is a round trip into the page.
 */
import puppeteer from '@cloudflare/puppeteer';

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

/** How long a resolved browser stays around for the download that follows. */
const KEEP_MS = 120000;

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** The highest picture offered with sound, capped so one file stays small. */
const PLAIN_MAX = 720;
/** The highest picture offered without sound — beyond this a file is huge. */
const HIGH_MAX = 1080;

/**
 * One player call, made from inside the page. Three clients are worth asking:
 * ANDROID answers with plain links but sometimes leaves the muxed file out, the
 * page's own WEB context knows most but hands back ciphered links, and iOS is
 * in between. Their lists are merged, so a file one client forgot is still
 * there when another one had it.
 */
function playerCall(page, id, client) {
  return page.evaluate(
    async (videoId, which) => {
      const visitor = window.ytcfg?.get?.('VISITOR_DATA') ?? '';
      const webContext = window.ytcfg?.get?.('INNERTUBE_CONTEXT') ?? null;
      const webVersion = String(window.ytcfg?.get?.('INNERTUBE_CLIENT_VERSION') ?? '');
      const webKey = String(window.ytcfg?.get?.('INNERTUBE_API_KEY') ?? '');
      // Without the page's own signature timestamp the web player answers
      // "The page needs to be reloaded" instead of the streaming data.
      const stamp = Number(window.ytcfg?.get?.('STS') ?? 0) || null;

      const profiles = {
        android: () => ({
          endpoint: '/youtubei/v1/player?prettyPrint=false',
          headers: {
            'content-type': 'application/json',
            'x-youtube-client-name': '3',
            'x-youtube-client-version': '20.10.38',
            ...(visitor ? { 'x-goog-visitor-id': visitor } : {}),
          },
          body: {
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
          },
        }),
        ios: () => ({
          endpoint: '/youtubei/v1/player?prettyPrint=false',
          headers: {
            'content-type': 'application/json',
            'x-youtube-client-name': '5',
            'x-youtube-client-version': '20.10.1',
            ...(visitor ? { 'x-goog-visitor-id': visitor } : {}),
          },
          body: {
            context: {
              client: {
                clientName: 'IOS',
                clientVersion: '20.10.1',
                deviceMake: 'Apple',
                deviceModel: 'iPhone16,2',
                osName: 'iPhone',
                osVersion: '18.3.2.22D82',
                hl: 'he',
                gl: 'IL',
                ...(visitor ? { visitorData: visitor } : {}),
              },
            },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
            playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
          },
        }),
        // The VR client still answers with a plain progressive file when the
        // phone clients leave it out, which is what a one file download needs.
        android_vr: () => ({
          endpoint: '/youtubei/v1/player?prettyPrint=false',
          headers: {
            'content-type': 'application/json',
            'x-youtube-client-name': '28',
            'x-youtube-client-version': '1.62.27',
            ...(visitor ? { 'x-goog-visitor-id': visitor } : {}),
          },
          body: {
            context: {
              client: {
                clientName: 'ANDROID_VR',
                clientVersion: '1.62.27',
                deviceMake: 'Oculus',
                deviceModel: 'Quest 3',
                androidSdkVersion: 32,
                osName: 'Android',
                osVersion: '12L',
                hl: 'he',
                gl: 'IL',
                ...(visitor ? { visitorData: visitor } : {}),
              },
            },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
            playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
          },
        }),
        web: () => ({
          endpoint: `/youtubei/v1/player?prettyPrint=false&key=${webKey}`,
          headers: {
            'content-type': 'application/json',
            'x-youtube-client-name': '1',
            'x-youtube-client-version': webVersion,
          },
          body: {
            context: webContext,
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
            playbackContext: {
              contentPlaybackContext: { signatureTimestamp: stamp, html5Preference: 'HTML5_PREF_WANTS' },
            },
          },
        }),
      };
      const usable = (name) => name !== 'web' || (webKey && webContext);
      const build = profiles[which] && usable(which) ? profiles[which] : profiles.android;
      const profile = build();

      const res = await fetch(profile.endpoint, {
        method: 'POST',
        headers: profile.headers,
        body: JSON.stringify(profile.body),
      });
      const answer = await res.json().catch(() => null);
      const status = answer?.playabilityStatus?.status ?? `http ${res.status}`;
      const details = answer?.videoDetails ?? {};
      // `formats` is the progressive list — the files that carry picture and
      // sound together. Some clients omit `audioQuality` on those, so the list
      // they came in is the reliable sign of a muxed file.
      const list = [
        ...(answer?.streamingData?.formats ?? []).map((format) => ({ ...format, muxedHint: true })),
        ...(answer?.streamingData?.adaptiveFormats ?? []),
      ];
      const formats = list.map((format) => {
        const mime = String(format.mimeType ?? '').split(';')[0];
        const video = /^video\//.test(mime);
        return {
          itag: Number(format.itag ?? 0),
          kind: /^audio\//.test(mime) ? 'audio' : video ? 'video' : 'other',
          mime,
          label: String(format.qualityLabel ?? format.audioQuality ?? ''),
          container: /webm/.test(mime) ? 'webm' : /mp4/.test(mime) ? 'mp4' : 'bin',
          muxed: video && (Boolean(format.muxedHint) || Boolean(format.audioQuality)),
          bytes: Number(format.contentLength ?? 0),
          width: Number(format.width ?? 0),
          height: Number(format.height ?? 0),
          bitrate: Number(format.bitrate ?? 0),
          url: String(format.url ?? ''),
        };
      });
      return {
        status,
        reason: String(answer?.playabilityStatus?.reason ?? ''),
        title: String(details.title ?? ''),
        author: String(details.author ?? ''),
        seconds: Number(details.lengthSeconds ?? 0),
        thumb: (details.thumbnail?.thumbnails ?? []).at(-1)?.url ?? '',
        formats,
      };
    },
    id,
    client,
  );
}

/** Both answers, one list: a format that arrived without a link keeps the one that had it. */
function mergeFormats(answers) {
  const merged = new Map();
  for (const answer of answers) {
    for (const format of answer?.formats ?? []) {
      if (!format.itag) continue;
      const seen = merged.get(format.itag);
      if (!seen) {
        merged.set(format.itag, { ...format, urls: format.url ? [format.url] : [] });
        continue;
      }
      // Every client hands out its own address for the same file, and some of
      // them only serve the first megabyte before answering 403. Keeping them
      // all means a blocked read can simply move to the next address.
      const urls = [...new Set([...(seen.urls ?? []), ...(format.url ? [format.url] : [])])];
      merged.set(format.itag, {
        ...seen,
        url: seen.url || format.url,
        urls,
        bytes: seen.bytes > 1024 ? seen.bytes : format.bytes,
        muxed: seen.muxed || format.muxed,
      });
    }
  }
  return [...merged.values()];
}

const byHeight = (a, b) => b.height - a.height || b.bitrate - a.bitrate;

/** The three named files, plus every quality a viewer may want to pick. */
function pick(formats) {
  const playable = formats.filter((format) => format.url && format.kind !== 'other');

  const muxedMp4 = playable.filter(
    (f) => f.muxed && f.container === 'mp4' && f.height && f.height <= PLAIN_MAX,
  );
  const muxedAny = playable.filter((f) => f.muxed && f.height && f.height <= PLAIN_MAX);
  const plainList = (muxedMp4.length ? muxedMp4 : muxedAny).sort(byHeight);

  // High quality picture: no sound, so the same file cannot be both.
  const videoOnly = playable.filter(
    (f) => !f.muxed && f.kind === 'video' && f.height && f.height <= HIGH_MAX,
  );
  const videoMp4 = videoOnly.filter((f) => f.container === 'mp4');
  const videoList = (videoMp4.length ? videoMp4 : videoOnly)
    .sort((a, b) => a.height - b.height || b.bitrate - a.bitrate)
    .filter((f, at, all) => at === 0 || f.height !== all[at - 1].height)
    .reverse();

  const audioPool = playable.filter((f) => f.kind === 'audio');
  const audioMp4 = audioPool.filter((f) => f.container === 'mp4');
  const audioList = (audioMp4.length ? audioMp4 : audioPool).sort((a, b) => b.bitrate - a.bitrate);

  // A silent picture must never be handed out as "video with sound", so when
  // YouTube offers no muxed file the page says so and offers the two parts.
  return {
    files: {
      ...(plainList.length ? { plain: plainList[0] } : {}),
      ...(videoList.length ? { video: videoList[0] } : {}),
      ...(audioList.length ? { audio: audioList[0] } : {}),
    },
    options: {
      plain: plainList,
      video: videoList,
      audio: audioList.slice(0, 1),
    },
  };
}

const summarize = (answer) => ({
  status: answer?.status ?? '',
  reason: answer?.reason ?? '',
  count: answer?.formats?.length ?? 0,
  withUrl: answer?.formats?.filter((f) => f.url).length ?? 0,
  muxed: answer?.formats?.filter((f) => f.muxed && f.url).length ?? 0,
  formats: (answer?.formats ?? []).map((f) => ({
    itag: f.itag,
    kind: f.kind,
    mime: f.mime,
    height: f.height,
    bytes: f.bytes,
    muxed: f.muxed,
    link: f.url ? 'direct' : 'missing',
  })),
});

/**
 * Asks every client that is needed and turns the answers into the three files.
 * Another client is only worth its round trip when something is missing — that
 * is exactly the case where a video used to lose its sound or its picture.
 */
async function resolveIn(page, id, opts = {}) {
  const answers = [await playerCall(page, id, 'android')];
  let answer = answers[0];
  if (answer.status !== 'OK') {
    // the challenge the page solves takes a moment, one more try covers it
    await pause(1500);
    answers[0] = await playerCall(page, id, 'android');
    answer = answers[0];
  }
  if (answer.status !== 'OK') return { status: answer.status, reason: answer.reason };

  let chosen = pick(mergeFormats(answers));
  const missing = () => !chosen.files.plain || !chosen.files.video || !chosen.files.audio;
  for (const client of opts.both ? ['ios', 'android_vr', 'web'] : ['ios', 'android_vr']) {
    if (!opts.both && !missing()) break;
    const extra = await playerCall(page, id, client).catch((err) => ({
      status: `${client} failed`,
      reason: String(err.message ?? err),
      formats: [],
    }));
    answers.push(extra);
    if (extra.status === 'OK' && (extra.formats ?? []).some((format) => format.url)) {
      chosen = pick(mergeFormats(answers));
    }
  }

  if (!chosen.files.plain || !chosen.files.audio) {
    // A second identical ask often comes back with the progressive file the
    // first one forgot, and it costs a third of a second instead of a retry.
    const again = await playerCall(page, id, 'android').catch(() => null);
    if (again?.status === 'OK') {
      answers.push(again);
      chosen = pick(mergeFormats(answers));
    }
  }

  return {
    status: 'OK',
    title: answer.title,
    author: answer.author,
    seconds: answer.seconds,
    thumb: answer.thumb,
    ...chosen,
    debug: answers.map(summarize),
  };
}

/**
 * The free plan allows one new browser every twenty seconds, so the browser
 * that resolved a video is kept and handed to the download that follows, and
 * a rate limited launch waits instead of failing the request.
 */
const kept = new Map();
const sweeps = new Map();

/** Closes a kept browser only after the download that borrowed it has gone quiet. */
function arm(browser, id, after = KEEP_MS) {
  clearTimeout(sweeps.get(browser));
  sweeps.set(
    browser,
    setTimeout(() => {
      sweeps.delete(browser);
      kept.delete(id);
      browser.close().catch(() => {});
    }, after),
  );
}

/**
 * A finished download does not close the browser at once: the same video is
 * often downloaded twice (picture, then sound), and joining a live session is
 * instant while opening a new one waits out the twenty second limit. A short
 * grace keeps that second click fast without spending much browser time.
 */
export function release(handle, after = 15000) {
  if (!handle?.browser) return;
  arm(handle.browser, handle.id, after);
}

/** Called on every chunk, so a long download is never cut off by the idle sweep. */
export function touch(handle) {
  if (handle?.browser) arm(handle.browser, handle.id);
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
      return await puppeteer.launch(env.BROWSER, { keep_alive: KEEP_MS });
    } catch (err) {
      const message = String(err.message ?? err);
      if (!/429|rate limit|time limit/i.test(message) || attempt === 7) throw err;
      await pause(3000);
    }
  }
  throw new Error('the browser could not be opened');
}

/** The page of a kept session that already sits on YouTube, or a fresh one. */
async function pageOf(browser) {
  const pages = await browser.pages();
  const ready = pages.find((page) => /^https?:\/\/(www\.|m\.)?youtube\.com\//.test(page.url()));
  if (ready) return ready;
  const page = pages[0] ?? (await browser.newPage());
  await page.setUserAgent(UA);
  await page.goto('https://www.youtube.com/?hl=he&gl=IL', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => Boolean(window.ytcfg), { timeout: 15000 }).catch(() => {});
  await pause(300);
  return page;
}

/** Opens the home page, which is lighter than a watch page, and asks. */
export async function openPlayer(env, id, opts = {}) {
  if (!env?.BROWSER) return { status: 'no browser binding' };
  const cached = kept.get(id);
  kept.delete(id);
  if (cached && Date.now() - cached.at < KEEP_MS && (await alive(cached.handle))) {
    return { ...cached.answer, browser: cached.handle.browser, page: cached.handle.page };
  }
  if (cached) await closePlayer({ browser: cached.handle.browser });

  const timing = {};
  const clockFrom = Date.now();
  let browser = null;

  // The browser that resolved the video is still alive; joining it skips the
  // twenty second limit on opening a new one and keeps the same file links.
  if (opts.session) {
    try {
      browser = await puppeteer.connect(env.BROWSER, opts.session);
      timing.connectMs = Date.now() - clockFrom;
      const page = await pageOf(browser);
      const ready = Date.now();
      const answer = await resolveIn(page, id, opts);
      timing.askMs = Date.now() - ready;
      if (answer.status === 'OK') {
        const out = { ...answer, timing: { ...timing, totalMs: Date.now() - clockFrom } };
        kept.set(id, { at: Date.now(), answer: out, handle: { browser, page } });
        arm(browser, id);
        return { ...out, browser, page, session: opts.session };
      }
      await browser.close().catch(() => {});
      browser = null;
    } catch {
      browser = null;
    }
  }

  try {
    browser = await launch(env);
    timing.launchMs = Date.now() - clockFrom;
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    const afterPage = Date.now();
    await page.goto('https://www.youtube.com/?hl=he&gl=IL', { waitUntil: 'domcontentloaded', timeout: 30000 });
    timing.gotoMs = Date.now() - afterPage;
    await page.waitForFunction(() => Boolean(window.ytcfg), { timeout: 15000 }).catch(() => {});
    await pause(400);
    const ready = Date.now();

    const answer = await resolveIn(page, id, opts);
    timing.askMs = Date.now() - ready;
    if (answer.status !== 'OK') {
      await browser.close().catch(() => {});
      return { status: answer.status, reason: answer.reason };
    }

    const out = { ...answer, timing: { ...timing, totalMs: Date.now() - clockFrom } };
    kept.set(id, { at: Date.now(), answer: out, handle: { browser, page } });
    arm(browser, id);
    return { ...out, browser, page, session: browser.sessionId?.() ?? '' };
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

