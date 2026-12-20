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

/**
 * YouTube decides what to hand over partly by the User-Agent it sees, and a
 * player call that says ANDROID while the page reports desktop Chrome is
 * answered without the one file that carries picture and sound together. Those
 * files simply went missing, which is why a video sometimes arrived with no
 * sound. Each client is now asked under a User-Agent that matches it.
 */
const UA_ANDROID =
  'com.google.android.youtube/20.10.38 (Linux; U; Android 14; he_IL) gzip';
const UA_IOS =
  'com.google.ios.youtube/20.10.1 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
const UA_VR =
  'com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';

const CLIENT_UA = { android: UA_ANDROID, ios: UA_IOS, android_vr: UA_VR, web: UA };

/**
 * How long a resolved browser stays around for the download that follows.
 *
 * Browser time is what the free plan rations — ten minutes a day — and an idle
 * session spends it at the same rate as a working one. Two minutes of waiting
 * for a click that may never come is a third of a download's allowance; forty
 * five seconds is enough to read the card and press the button, and a click
 * after that simply opens a new browser.
 */
const KEEP_MS = 45000;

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
async function playerCall(page, id, client) {
  // The claim and the User-Agent must agree, or YouTube leaves the muxed file
  // out of its answer.
  await page.setUserAgent(CLIENT_UA[client] ?? UA).catch(() => {});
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
          codec: (function () {
            const detail = String(format.mimeType ?? '').split(';')[1] ?? '';
            if (/avc1/i.test(detail)) return 'avc1';
            if (/av01|av1/i.test(detail)) return 'av01';
            if (/vp0?9/i.test(detail)) return 'vp9';
            if (/vp0?8/i.test(detail)) return 'vp8';
            if (/mp4a/i.test(detail)) return 'mp4a';
            if (/opus/i.test(detail)) return 'opus';
            return '';
          })(),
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

/**
 * H.264 in MP4 first, then anything else: an AV1 or VP9 file is a fragmented
 * stream that plenty of players cannot open at all, and the ones that can show
 * a made up length and jump to a broken place when the bar is dragged. That is
 * exactly "it plays but the time is wrong and seeking crashes".
 */
const fitRank = (f) => (f.container === 'mp4' ? 0 : 2) + (f.codec === 'avc1' ? 0 : 1);
const keepHeight = (f, at, all) => at === 0 || f.height !== all[at - 1].height;

/** The three named files, plus every quality a viewer may want to pick. */
function pick(formats) {
  const playable = formats.filter((format) => format.url && format.kind !== 'other');

  // Picture and sound in one file: the progressive list, best codec per height.
  const muxedAny = playable.filter((f) => f.muxed && f.height && f.height <= PLAIN_MAX);
  // Playability outranks size: a 720p VP9 file that no player will seek is
  // worse than a 360p H.264 one, and the list still offers the other.
  const plainList = muxedAny
    .slice()
    .sort((a, b) => fitRank(a) - fitRank(b) || b.height - a.height || b.bitrate - a.bitrate)
    .filter(keepHeight);

  // High quality picture: no sound, so the same file cannot be both.
  const videoOnly = playable.filter(
    (f) => !f.muxed && f.kind === 'video' && f.height && f.height <= HIGH_MAX,
  );
  const videoList = videoOnly
    .slice()
    .sort((a, b) => fitRank(a) - fitRank(b) || b.height - a.height || a.bitrate - b.bitrate)
    .filter(keepHeight);

  // Sound only: AAC carries the sound in every player, Opus does not.
  const audioPool = playable.filter((f) => f.kind === 'audio');
  const audioList = audioPool
    .slice()
    .sort((a, b) => (b.codec === 'mp4a' ? 1 : 0) - (a.codec === 'mp4a' ? 1 : 0) || b.bitrate - a.bitrate)
    .filter((f, at, all) => all.findIndex((g) => g.itag === f.itag) === at);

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
      audio: audioList.slice(0, 2),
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
  const answers = [];
  const tried = new Set();
  const ask = async (client) => {
    tried.add(client);
    const got = await playerCall(page, id, client).catch((err) => ({
      status: `${client} failed`,
      reason: String(err.message ?? err),
      formats: [],
    }));
    answers.push(got);
    return got;
  };

  // The ANDROID answer is usually enough, but it sometimes says the video is
  // unavailable while another client plays it, so every client gets a turn
  // until one of them says OK.
  let answer = null;
  for (const client of ['android', 'ios', 'android_vr', 'web']) {
    const got = await ask(client);
    if (got.status === 'OK') {
      answer = got;
      break;
    }
    if (!answer) answer = got;
  }
  if (!answer || answer.status !== 'OK') {
    // the challenge the page solves takes a moment, one more try covers it
    await pause(1500);
    const again = await playerCall(page, id, 'android').catch(() => null);
    if (again?.status === 'OK') {
      answers.push(again);
      answer = again;
    }
  }
  if (!answer || answer.status !== 'OK') {
    return { status: answer?.status ?? 'ERROR', reason: answer?.reason ?? '' };
  }

  let chosen = pick(mergeFormats(answers));
  // Music and picture both have to be on the card. The old single "plain"
  // file is no longer offered by YouTube, so its absence must not send us
  // hunting through every client on every lookup.
  const wanted = ['plain', 'video', 'audio'].includes(opts.kind) ? opts.kind : '';
  const missing = () => !chosen.files.video || !chosen.files.audio;
  const satisfied = () => (wanted ? Boolean(chosen.files[wanted]) : !missing());
  for (const client of ['ios', 'android_vr', 'web']) {
    // Nothing missing means nothing to fix by asking again, whether the whole
    // list or a single file was wanted.
    if (satisfied()) break;
    if (tried.has(client)) continue;
    const extra = await ask(client);
    if (extra.status === 'OK' && (extra.formats ?? []).some((format) => format.url)) {
      chosen = pick(mergeFormats(answers));
    }
  }

  if (!satisfied()) {
    // A second identical ask often comes back with a format the first one
    // forgot, and it costs a third of a second instead of a retry.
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
export function release(handle, after = 8000) {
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
  // The wait between new browsers is twenty seconds; a daily limit never ends
  // by waiting. Two retries cover the first and the second is not a minute of
  // the viewer's time spent on a refusal.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await puppeteer.launch(env.BROWSER, { keep_alive: KEEP_MS });
    } catch (err) {
      const message = String(err.message ?? err);
      if (!/429|rate limit|time limit/i.test(message) || attempt === 4) throw err;
      // The window is twenty seconds and a refusal says nothing about how much
      // of it is left, so the wait grows instead of giving up after nine.
      await pause(4000 + attempt * 2000);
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
        // The bytes are read under the plain browser identity, the one that
        // already worked, whatever the player call claimed to be.
        await page.setUserAgent(UA).catch(() => {});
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
    await page.setUserAgent(UA).catch(() => {});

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
        if (!res.ok && res.status !== 206) return { error: `YouTube השיב ${res.status}` };
        const bytes = new Uint8Array(await res.arrayBuffer());
        let binary = '';
        for (let at = 0; at < bytes.length; at += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
        }
        const seen = /bytes\s+(\d+)-(\d+)\/(\d+)/.exec(res.headers.get('content-range') ?? '');
        // Most answers name the window they came in, and that name wins: asking
        // for 5000000 and getting the window that starts at 4194304 is a real
        // answer from these addresses, and placing it at 5000000 is what made
        // files that play and then refuse to seek.
        //
        // Some answers come as a 206 with no `content-range` at all — measured
        // here, not guessed: `status 206, content-range: ""` for a one megabyte
        // window. Reading those as "starts at 0" put every window at the start
        // of the file, so every read after the first was a window past the end
        // of its own answer: zero bytes, for the whole file. A 206 without the
        // header is still the window that was asked for, which is what `from`
        // is. A 200 is the whole file, so it really does start at 0.
        return {
          data: btoa(binary),
          start: seen ? Number(seen[1]) : res.status === 206 ? from : 0,
          total: seen ? Number(seen[3]) : 0,
        };
      },
      url,
      start,
      end,
    )
    .then((answer) => {
      if (answer?.error) throw new Error(answer.error);
      const binary = atob(answer.data ?? '');
      const bytes = new Uint8Array(binary.length);
      for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
      return { bytes, start: Number(answer.start ?? 0), total: Number(answer.total ?? 0) };
    });
}

/**
 * A whole file, read once inside the page and kept there so windows can be
 * sliced out of memory.
 *
 * Some addresses answer the first megabyte and then 403 every ranged read after
 * it — measured here: `range=1000000-1999999` came back 403 on all eleven
 * addresses of the same audio file. The same address serves the whole file in
 * one plain request, so a file that refuses windows is read once and sliced in
 * the page instead of being given up on. It is only worth it for a file that
 * fits comfortably: the bytes live in the tab, not on disk.
 */
export function readWholeSlice(page, url, from, to) {
  return page
    .evaluate(
      async (address, f, t) => {
        try {
          window.__whole = window.__whole || new Map();
          let body = window.__whole.get(address);
          if (!body) {
            const res = await fetch(address);
            if (!res.ok) return { error: `YouTube השיב ${res.status}` };
            body = new Uint8Array(await res.arrayBuffer());
            window.__whole.set(address, body);
          }
          const part = body.subarray(f, Math.min(t + 1, body.length));
          let binary = '';
          for (let at = 0; at < part.length; at += 0x8000) {
            binary += String.fromCharCode(...part.subarray(at, at + 0x8000));
          }
          return { data: btoa(binary), start: f, total: body.length };
        } catch (err) {
          return { error: String(err?.message ?? err) };
        }
      },
      url,
      from,
      to,
    )
    .then((answer) => {
      if (answer?.error) throw new Error(answer.error);
      const binary = atob(answer.data ?? '');
      const bytes = new Uint8Array(binary.length);
      for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
      return { bytes, start: Number(answer.start ?? from), total: Number(answer.total ?? 0) };
    });
}

/**
 * The real size of a file. The muxed progressive file carries
 * `contentLength: 1` as a placeholder, and its CDN answers a ranged read
 * without a `content-range` header, so the size is read from the header of an
 * unscaled read instead, cancelled as soon as the headers arrive.
 */
/**
 * The sizes of several files in one trip into the browser. Each one is a
 * separate request, so waiting for them one after another is three waits where
 * one would do.
 */
export async function sizesOf(page, files) {
  const asked = Object.entries(files).filter(([, file]) => file?.url && !(file.bytes > 1024));
  if (!asked.length) return {};
  const answer = await page
    .evaluate(async (entries) => {
      const out = {};
      await Promise.all(
        entries.map(async ([kind, address]) => {
          try {
            const ranged = await fetch(address, { headers: { range: 'bytes=0-0' } });
            const seen = /bytes\s+\d+-\d+\/(\d+)/.exec(ranged.headers.get('content-range') ?? '');
            await ranged.body?.cancel?.().catch?.(() => {});
            if (seen) {
              out[kind] = Number(seen[1]);
              return;
            }
            const whole = await fetch(address);
            out[kind] = Number(whole.headers.get('content-length') ?? 0);
            await whole.body?.cancel?.().catch?.(() => {});
          } catch {
            out[kind] = 0;
          }
        }),
      );
      return out;
    },
    asked.map(([kind, file]) => [kind, file.url]),
  )
    .catch(() => ({}));
  return answer ?? {};
}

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

