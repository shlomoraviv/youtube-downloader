/**
 * A YouTube downloader that runs entirely on Cloudflare.
 *
 * The extension never talks to YouTube: a kosher filter blocks both
 * `youtube.com` and `googlevideo.com`, while this Worker's own hostname is
 * reachable. So the Worker gets the file and hands it over.
 *
 * Getting it is the part that changed. YouTube answers this Worker's own
 * address with "sign in to confirm you're not a bot", for every client, with
 * or without a visitor id, and it now refuses the plain `fetch` it used to
 * accept. A real browser is not refused, because the page runs the player and
 * carries the state YouTube wants — and the file address is tied to the
 * browser that produced it, so reading it from here is answered with 403.
 * Everything therefore happens inside Cloudflare Browser Run: the page asks
 * the player, and the bytes are read back from that same page in ranges and
 * streamed out of this Worker.
 *
 * Speed is the browser's round trip, not the network: every chunk is a call
 * into the page and comes back as text, so chunks used to be read one after
 * another and a download crawled. Several chunks are now in flight at once and
 * leave in order, which hides those round trips.
 *
 * Browser Run gives ten minutes a day on the free plan. One resolution takes
 * about four seconds, so roughly a hundred and fifty fit; a download spends
 * browser time for as long as it runs, and parallel reads cut that in four.
 *
 * One resolution returns three files:
 *   plain  360p or 720p, picture and sound in one file, ready to save
 *   video  picture only, up to 1080p, to be joined with `audio`
 *   audio  the sound only, an M4A (or WebM) with no length limit
 * plus `options`, the other sizes to choose from, since a 4K file is vast.
 *
 * Routes:
 *   GET /                              health line
 *   GET /api/info?v=ID                 title, author, length, and the files
 *   GET /api/file?v=ID&kind=KIND        the bytes, ranges included
 *                                      optional &itag=N to pick an option
 *   GET /api/thumb?v=ID                the cover picture, so the page never
 *                                      asks i.ytimg.com (a filter blocks it)
 */
import { openPlayer, closePlayer, readRange, readWholeSlice, release, sizeOf, sizesOf, touch } from './resolve.js';
import { createReader } from './bytes.js';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'range, content-type',
  'access-control-expose-headers': 'content-length, content-range, content-disposition',
};

/**
 * YouTube hands out at most about a megabyte per ranged read, so a chunk is one
 * read: asking for more only adds a second trip inside the same lane. Several
 * lanes then leave together, which is what keeps the pipe full while the
 * browser is still answering.
 */
const CHUNK = 1_000_000;
const LANES = 8;

function json(value, status = 200) {
  return new Response(JSON.stringify(value, null, 1), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

/** Accepts a watch URL, a share URL, a shorts URL, or a bare id. */
function videoId(input) {
  const raw = String(input ?? '').trim();
  if (/^[\w-]{11}$/.test(raw)) return raw;
  const patterns = [
    /[?&]v=([\w-]{11})/,
    /youtu\.be\/([\w-]{11})/,
    /\/shorts\/([\w-]{11})/,
    /\/embed\/([\w-]{11})/,
    /\/live\/([\w-]{11})/,
  ];
  for (const pattern of patterns) {
    const found = raw.match(pattern);
    if (found) return found[1];
  }
  return '';
}

/** Rejects names Windows, macOS and Android refuse to save. */
function fileName(title, author, suffix) {
  const clean = (value) =>
    String(value ?? '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  const name = clean(author) ? `${clean(title)} - ${clean(author)}` : clean(title) || 'video';
  return `${name.slice(0, 110)}${suffix}`;
}

/** WebM only turns up when YouTube offered no MP4 for that file. */
function suffixOf(file) {
  if (file?.container === 'webm') return '.webm';
  return file?.kind === 'audio' ? '.m4a' : '.mp4';
}

function describe(file, id, origin, session) {
  return {
    kind: file.kind,
    itag: file.itag,
    label: file.label,
    height: file.height,
    width: file.width,
    container: file.container,
    codec: file.codec ?? '',
    bytes: file.bytes,
    url: `${origin}/api/file?v=${id}&kind=${file.kind}&itag=${file.itag}${session ? `&s=${session}` : ''}`,
    file: fileName(file.title, file.author, suffixOf(file)),
  };
}

/**
 * The thumbnail is an ordinary public picture, so it needs no browser: the
 * sizes are asked from largest to smallest and the first real one is relayed.
 * YouTube answers a missing size with a tiny grey placeholder, hence the floor.
 */
const THUMBS = [
  { name: 'maxresdefault', floor: 5000 },
  { name: 'sddefault', floor: 5000 },
  { name: 'hqdefault', floor: 1500 },
  { name: 'mqdefault', floor: 800 },
];

async function thumbnail(id) {
  for (const size of THUMBS) {
    try {
      const answer = await fetch(`https://i.ytimg.com/vi/${id}/${size.name}.jpg`, {
        cf: { cacheEverything: true, cacheTtl: 21600 },
      });
      if (!answer.ok) continue;
      const bytes = await answer.arrayBuffer();
      if (bytes.byteLength < size.floor) continue;
      return new Response(bytes, {
        headers: {
          'content-type': 'image/jpeg',
          'content-length': String(bytes.byteLength),
          'cache-control': 'public, max-age=21600',
          ...CORS,
        },
      });
    } catch {
      // a blocked or missing size is simply the next one's turn
    }
  }
  return null;
}

function rangeOf(header, total) {
  const found = /bytes=(\d*)-(\d*)/.exec(String(header ?? ''));
  if (!found) return null;
  const start = found[1] ? Number(found[1]) : 0;
  const end = found[2] ? Math.min(Number(found[2]), total - 1) : total - 1;
  if (!Number.isFinite(start) || start > end) return null;
  return { start, end };
}

/* ── הורדה בענן (GitHub Actions) ─────────────────────────────────────────
 * יוטיוב לא מספקת יותר קובץ אחד עם קול, ולכן ה-Worker לא יכול למסור כזה.
 * במקום זה הוא מבקש מ-GitHub Actions להוריד את הזרמים, למזג אותם עם
 * ffmpeg ולהעלות קובץ MP4 אחד עם קול. ה-Worker עוקב אחרי הריצה ומחזיר
 * קישור לקובץ เมื่อ הוא מוכן.
 */
const REPO = 'shlomoraviv/youtube-downloader';
const ORDER_WORKFLOW = 'order.yml';

function fromSite(request) {
  const origin = request.headers.get('origin') ?? '';
  const referer = request.headers.get('referer') ?? '';
  return (
    origin === 'https://shlomoraviv.github.io' ||
    origin.startsWith('http://localhost:') ||
    origin.startsWith('http://127.0.0.1:') ||
    referer.startsWith('https://shlomoraviv.github.io/')
  );
}

function github(env, path, init = {}) {
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'raviv-youtube-site',
      authorization: `Bearer ${env.GITHUB_TOKEN ?? ''}`,
      'x-github-api-version': '2022-11-28',
      ...(init.headers ?? {}),
    },
  });
}

async function releaseFile(env, order) {
  const res = await github(env, `/repos/${REPO}/releases/tags/dl-${encodeURIComponent(order)}`);
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const asset = (data?.assets ?? []).find((item) => /\.(mp4|m4a)$/i.test(item.name));
  if (!asset) return null;
  return { url: asset.browser_download_url, name: asset.name, bytes: Number(asset.size) || 0 };
}

async function orderRuns(env, order) {
  const res = await github(
    env,
    `/repos/${REPO}/actions/workflows/${ORDER_WORKFLOW}/runs?event=workflow_dispatch&per_page=50`,
  );
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  const title = `order-${order}`;
  return (data?.workflow_runs ?? []).filter((run) => run.display_title === title);
}

async function orderState(env, order, start, id, height, kind) {
  const file = await releaseFile(env, order);
  if (file) return { ok: true, state: 'done', order, ...file };

  const runs = await orderRuns(env, order);
  const active = runs.find((run) =>
    ['queued', 'in_progress', 'waiting', 'requested', 'pending'].includes(run.status),
  );
  if (active) {
    return {
      ok: true,
      state: active.status === 'in_progress' ? 'working' : 'queued',
      order,
      runId: active.id,
    };
  }
  if (!start) {
    const latest = runs[0];
    if (latest?.conclusion && latest.conclusion !== 'success') return { ok: true, state: 'failed', order };
    if (latest?.conclusion === 'success') return { ok: true, state: 'working', order };
    return { ok: true, state: 'queued', order };
  }

  if (!env.GITHUB_TOKEN) {
    return { ok: false, error: 'השרת לא מוגדר להורדה בענן', detail: 'GITHUB_TOKEN' };
  }

  // Do not let one page flood the queue: five builds in flight is plenty.
  const all = await github(
    env,
    `/repos/${REPO}/actions/workflows/${ORDER_WORKFLOW}/runs?event=workflow_dispatch&per_page=30`,
  );
  if (all.ok) {
    const data = await all.json().catch(() => null);
    const busy = (data?.workflow_runs ?? []).filter((run) =>
      ['queued', 'in_progress', 'waiting', 'requested', 'pending'].includes(run.status),
    ).length;
    if (busy >= 5) return { ok: false, error: 'יש כרגע הרבה הורדות בתור', detail: 'נסו שוב בעוד דקה.' };
  }

  const dispatched = await github(env, `/repos/${REPO}/actions/workflows/${ORDER_WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ref: 'main',
      inputs: { id, height: String(height), kind, order },
    }),
  });
  if (!dispatched.ok) {
    const text = await dispatched.text().catch(() => '');
    return {
      ok: false,
      error: 'לא הצלחתי לפתוח הורדה בענן',
      detail: `GitHub ${dispatched.status} ${text.slice(0, 120)}`,
    };
  }
  return { ok: true, state: 'queued', order };
}

function servedState(state, origin) {
  if (state?.state === 'done' && state.url) {
    return {
      ...state,
      url: `${origin}/api/order-file?order=${encodeURIComponent(state.order)}`,
    };
  }
  return state;
}

function cleanDownloadName(input, fallback) {
  const clean = String(input ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return clean ? clean.slice(0, 140) : fallback;
}

/**
 * Hands a finished cloud build over from this Worker's own host, so the page
 * never has to go to github.com or release-assets.githubusercontent.com —
 * hosts a kosher filter can block or replace just like YouTube's. The GitHub
 * asset is streamed through as it is, ranges included.
 */
async function orderDownload(url, env, request) {
  const order = String(url.searchParams.get('order') ?? '');
  if (!/^[A-Za-z0-9_-]{13,40}$/.test(order)) {
    return json({ ok: false, error: 'מזהה הזמנה לא תקין' }, 400);
  }
  const file = await releaseFile(env, order);
  if (!file) return json({ ok: false, error: 'הקובץ עוד לא מוכן' }, 404);

  const range = request.headers.get('range');
  const upstream = await fetch(file.url, {
    method: request.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: range ? { range } : {},
    redirect: 'follow',
  }).catch(() => null);
  if (!upstream || (upstream.status !== 200 && upstream.status !== 206)) {
    return json(
      { ok: false, error: 'הקובץ לא זמין כרגע', detail: `GitHub ${upstream?.status ?? 'network'}` },
      502,
    );
  }

  const suffix = (/\.[A-Za-z0-9]+$/.exec(file.name) ?? ['.mp4'])[0];
  const wanted = cleanDownloadName(url.searchParams.get('name'), '');
  const name = wanted
    ? wanted.toLowerCase().endsWith(suffix.toLowerCase())
      ? wanted
      : `${wanted}${suffix}`
    : file.name;

  const headers = new Headers({
    'content-type': 'application/octet-stream',
    'accept-ranges': 'bytes',
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    'cache-control': 'no-store',
    ...CORS,
  });
  const length = upstream.headers.get('content-length');
  if (length) headers.set('content-length', length);
  const contentRange = upstream.headers.get('content-range');
  if (contentRange) headers.set('content-range', contentRange);

  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}

async function handleOrder(url, env, request) {
  if (!fromSite(request)) return json({ ok: false, error: 'גישה נדחתה' }, 403);

  if (url.pathname === '/api/order-status') {
    const order = String(url.searchParams.get('order') ?? '');
    if (!/^[A-Za-z0-9_-]{13,40}$/.test(order)) {
      return json({ ok: false, error: 'מזהה הזמנה לא תקין' }, 400);
    }
    return json(servedState(await orderState(env, order, false), url.origin));
  }

  const id = videoId(url.searchParams.get('v') ?? url.searchParams.get('id') ?? '');
  if (!id) return json({ ok: false, error: 'לא זוהה קישור ליוטיוב' }, 400);
  const kind = url.searchParams.get('kind') === 'audio' ? 'audio' : 'video';
  const asked = Number(url.searchParams.get('height') ?? 480) || 480;
  // Heights are not always round numbers (vertical videos offer 256p or 640p),
  // so the number the page asked for is kept as it is.
  const height = kind === 'audio' ? 0 : Math.max(144, Math.min(2160, Math.round(asked)));
  const order = kind === 'audio' ? `${id}-audio` : `${id}-${height}`;
  const state = await orderState(env, order, true, id, height, kind);
  return json(servedState(state, url.origin));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === '/api/order' || url.pathname === '/api/order-status') {
      return handleOrder(url, env, request);
    }

    if (url.pathname === '/api/order-file') {
      return orderDownload(url, env, request);
    }

    if (url.pathname === '/' || url.pathname === '/health') {
      return json({
        ok: true,
        what: 'YouTube downloader for the Chrome extension',
        routes: ['/api/info?v=ID', '/api/file?v=ID&kind=plain|video|audio', '/api/thumb?v=ID'],
        browser: Boolean(env.BROWSER),
        lanes: LANES,
        chunk: CHUNK,
      });
    }

    if (url.pathname === '/api/thumb') {
      const wanted = videoId(url.searchParams.get('v') ?? url.searchParams.get('url') ?? '');
      if (!wanted) return json({ ok: false, error: 'לא זוהה קישור ליוטיוב' }, 400);
      const picture = await thumbnail(wanted);
      if (!picture) return json({ ok: false, error: 'לא נמצאה תמונה לסרטון' }, 404);
      return picture;
    }

    if (/^\/api\/(info|file|formats)$/.test(url.pathname) === false) {
      return json({ ok: false, error: 'not found' }, 404);
    }

    const id = videoId(url.searchParams.get('v') ?? url.searchParams.get('url') ?? '');
    if (!id) return json({ ok: false, error: 'לא זוהה קישור ליוטיוב' }, 400);

    const wantsFile = url.pathname === '/api/file';
    const kindParam = url.searchParams.get('kind');
    const kind = ['plain', 'video', 'audio'].includes(kindParam) ? kindParam : 'plain';
    const itag = Number(url.searchParams.get('itag') ?? 0);

    const handle = await openPlayer(env, id, {
      // A download needs one file; asking for the whole list before it starts
      // is a second or two of waiting for nothing.
      both: !wantsFile,
      kind: wantsFile ? kind : '',
      itag,
      session: url.searchParams.get('s') ?? '',
    });
    handle.id = id;
    if (handle.status !== 'OK') {
      return json(
        {
          ok: false,
          id,
          error:
            handle.status === 'no browser binding'
              ? 'הדפדפן בענן לא מחובר לשרת'
              : 'YouTube לא הסכים למסור את הסרטון',
          detail: handle.reason ?? handle.status ?? '',
        },
        502,
      );
    }

    if (url.pathname === '/api/formats') {
      // What each client actually offered — the answer to "why is a button
      // missing" without guessing at YouTube's mood.
      await closePlayer(handle);
      return json({
        ok: true,
        id,
        files: Object.keys(handle.files),
        timing: handle.timing ?? {},
        debug: handle.debug ?? [],
      });
    }

    if (url.pathname === '/api/info') {
      // The download now runs in GitHub Actions with a merged picture and
      // sound, so nothing needs to keep this browser alive afterwards. The
      // site only reads the title, picture and the list of sizes.
      const session = '';
      try {
        // The player often leaves the size out of the muxed file, so the three
        // files are measured — all in one trip into the browser.
        const sizes = {};
        const unknown = {};
        for (const [kind, file] of Object.entries(handle.files)) {
          if (file.bytes > 1024) sizes[kind] = file.bytes;
          else unknown[kind] = file;
        }
        Object.assign(sizes, await sizesOf(handle.page, unknown));
        const title = String(handle.title ?? '');
        const author = String(handle.author ?? '');
        const fileOf = (kind, file, bytes) => {
          const made = describe({ ...file, kind, title, author }, id, url.origin, session);
          // Handing the measured size over as part of the link saves the
          // download a round trip into the browser just to ask how big it is.
          return { ...made, bytes, url: bytes > 1024 ? `${made.url}&bytes=${bytes}` : made.url };
        };

        const files = {};
        for (const [kind, file] of Object.entries(handle.files)) {
          files[kind] = {
            ...fileOf(kind, file, sizes[kind] ?? 0),
            seconds: Number(handle.seconds ?? 0),
          };
        }

        // The other sizes, so nobody is forced into a two hundred megabyte
        // file when a smaller one looks exactly as good on a phone.
        const options = Object.entries(handle.options ?? {}).map(([kind, list]) => [
          kind,
          list.map((file) => {
            // A quality that is also the default file already has its size.
            const same = handle.files[kind] && handle.files[kind].itag === file.itag;
            const size = file.bytes > 1024 ? file.bytes : same ? sizes[kind] ?? 0 : 0;
            return fileOf(kind, file, size);
          }),
        ]);
        const choices = Object.fromEntries(options);

        return json({
          ok: true,
          id,
          title,
          author,
          seconds: Number(handle.seconds ?? 0),
          thumb: String(handle.thumb ?? ''),
          files,
          options: choices,
          session,
        });
      } finally {
        // The lookup is done; closing the browser at once keeps the free daily
        // Browser Run minutes for the next lookup.
        await closePlayer(handle);
      }
    }

    // The file itself, read in ranges from the page that resolved it, and
    // streamed out as one download, so Chrome shows real progress.
    const listed = Object.values(handle.options ?? {}).flat();
    // An option that this resolution did not offer falls back to the default
    // of the same kind, so a stale link still downloads something.
    const wanted = itag ? listed.find((file) => file.itag === itag && file.kind === kind) : null;
    const file = wanted ?? handle.files[kind];
    if (!file) {
      await closePlayer(handle);
      return json({ ok: false, error: 'לקובץ הזה אין גרסה כזו' }, 404);
    }

    let total = 0;
    const hint = Number(url.searchParams.get('bytes') ?? 0);
    try {
      // The page already measured the file, so its number is trusted and the
      // extra round trip into the browser is skipped. It is a guess, though,
      // and the first read replaces it with the truth.
      total = hint > 1024 || file.bytes > 1024 ? Math.max(hint, file.bytes) : await sizeOf(handle.page, file);
      if (!total) total = await sizeOf(handle.page, file);
    } catch {
      total = file.bytes;
    }
    if (!total) {
      await closePlayer(handle);
      return json({ ok: false, error: 'לא הצלחתי לקרוא את גודל הקובץ' }, 502);
    }

    const asked = rangeOf(request.headers.get('range'), total);
    const start = asked?.start ?? 0;
    let end = asked?.end ?? total - 1;
    const name = fileName(handle.title, handle.author, suffixOf(file));

    // Every client hands out its own address for the same file, and some
    // addresses only serve the first megabytes. All of them are kept, and a
    // refused read moves on to the next one.
    const urls = [];
    for (const raw of (file.urls?.length ? file.urls : [file.url])) {
      if (!raw) continue;
      urls.push(raw);
      // Some addresses are minted as a "keepalive" prefetch, which only ever
      // serves its first megabyte. The same address without that hint is worth
      // a try before the file is given up on.
      try {
        const clean = new URL(raw);
        if (clean.searchParams.has('keepalive')) {
          clean.searchParams.delete('keepalive');
          urls.push(clean.toString());
        }
      } catch {
        // an address this Worker cannot parse is simply not used twice
      }
    }
    // The addresses and the reading itself, which places every window by the
    // offset YouTube says it begins at rather than the one that was asked for.
    const reader = createReader({
      urls,
      read: (link, at, to) => readRange(handle.page, link, at, to),
    });
    // The first chunk is read before any header is sent: a file that cannot be
    // read should say so, not arrive as an empty download.
    // Some addresses serve the first megabyte and answer every ranged read after
    // it with 403. Such a file is read whole, once, and sliced in the page — but
    // only while it still fits comfortably in the tab.
    const wholeOk = total <= 48 * 1024 * 1024;
    const sliceWhole = async (from, to) => {
      let last = null;
      for (const link of urls) {
        try {
          const whole = await readWholeSlice(handle.page, link, from, to);
          if (whole.bytes.length) return whole.bytes;
          last = new Error('חיתוך ריק');
        } catch (err) {
          last = err;
        }
      }
      throw last ?? new Error('הקריאה של הקובץ השלם נכשלה');
    };

    const firstStop = Math.min(end, start + CHUNK - 1);
    let head = null;
    let headError = null;
    try {
      head = await reader.readChunk(start, firstStop);
    } catch (err) {
      headError = err;
    }
    if ((!head || !head.length) && wholeOk) {
      head = await sliceWhole(start, firstStop).catch(() => null);
    }
    if (!head || !head.length) {
      await closePlayer(handle);
      return json(
        {
          ok: false,
          error: 'יוטיוב חסמה את הקריאה של הקובץ הזה',
          detail: String(headError?.message ?? headError ?? ''),
        },
        502,
      );
    }

    // The real length is settled here, before the browser is told anything: a
    // placeholder size from the player, a number left over from another quality
    // and a file that simply ends are all corrected in one place.
    const knownTotal = reader.known();
    if (knownTotal) {
      total = knownTotal;
      // A whole file is announced as a whole file, even when the guess was
      // small: a short content-length is a download that stops halfway.
      end = asked ? Math.min(asked.end, total - 1) : total - 1;
    } else if (head.length < firstStop - start + 1) {
      total = start + head.length;
      end = total - 1;
    }

    let cursor = start + head.length;
    let closed = false;
    const finish = async () => {
      if (closed) return;
      closed = true;
      release(handle);
    };

    // A window that fails is worth another try before the download is given
    // up on: these addresses answer a busy page with a refusal every so often,
    // and a second ask usually comes back with the bytes. Retrying here is also
    // what keeps one bad window from ending a whole file part way through.
    const readWindow = async (from, to) => {
      let last = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const bytes = await reader.readChunk(from, to);
          if (bytes.length) return bytes;
          last = new Error('תשובה ריקה מיוטיוב');
        } catch (err) {
          last = err;
        }
        if (attempt < 2) await new Promise((done) => setTimeout(done, 250 * (attempt + 1)));
      }
      // Windows refused, but the whole file is still readable: slice it instead
      // of failing a download that is already half way out.
      if (wholeOk) {
        try {
          return await sliceWhole(from, to);
        } catch {
          // fall through to the original error, which says more about the cause
        }
      }
      throw last ?? new Error('הקריאה נכשלה');
    };

    // Every chunk is a round trip into the browser. Filling the lanes before
    // waiting means the slow part — the trip — happens while data is already
    // leaving, instead of one chunk at a time.
    const lanes = [];
    const fill = () => {
      while (lanes.length < LANES && cursor <= end) {
        const from = cursor;
        const to = Math.min(end, cursor + CHUNK - 1);
        cursor = to + 1;
        lanes.push(
          readWindow(from, to).then(
            (bytes) => ({ bytes }),
            (error) => ({ error }),
          ),
        );
      }
    };
    fill();

    let sentHead = false;
    const stream = new ReadableStream({
      async pull(controller) {
        if (!sentHead) {
          sentHead = true;
          controller.enqueue(head);
          return;
        }
        const lane = lanes.shift();
        if (!lane) {
          controller.close();
          await finish();
          return;
        }
        fill();
        touch(handle);
        const result = await lane;
        if (result.error) {
          console.error('chunk failed', { id, kind, itag, error: String(result.error?.message ?? result.error) });
          controller.error(result.error);
          await finish();
          return;
        }
        controller.enqueue(result.bytes);
      },
      async cancel() {
        for (const lane of lanes) lane.catch(() => {});
        await finish();
      },
    });

    return new Response(stream, {
      status: asked ? 206 : 200,
      headers: {
        // A kosher filter reads `video/mp4` as video and swaps the body for its
        // own "this video does not match your filter" clip, which is why the
        // download used to end as a five second warning instead of a file.
        // A generic binary type is not something the filter has an opinion
        // about, and the name below still ends in .mp4 / .m4a.
        'content-type': 'application/octet-stream',
        'content-length': String(end - start + 1),
        'accept-ranges': 'bytes',
        ...(asked ? { 'content-range': `bytes ${start}-${end}/${total}` } : {}),
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'cache-control': 'no-store',
        ...CORS,
      },
    });
  },
};
