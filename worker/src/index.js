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
 * Browser Run gives ten minutes a day on the free plan. One resolution takes
 * about four seconds, so roughly a hundred and fifty fit; a download spends
 * browser time for as long as it runs, about four seconds for a sixteen
 * megabyte video.
 *
 * One resolution returns three files:
 *   plain  360p, picture and sound in one file, ready to save
 *   video  picture only, up to 1080p, to be joined with `audio`
 *   audio  the sound only, a plain M4A with no length limit
 *
 * Routes:
 *   GET /                              health line
 *   GET /api/info?v=ID                 title, author, length, and the files
 *   GET /api/file?v=ID&kind=KIND        the bytes, ranges included
 *   GET /api/thumb?v=ID                the cover picture, so the page never
 *                                      asks i.ytimg.com (a filter blocks it)
 */
import { openPlayer, closePlayer, readRange, sizeOf, touch } from './resolve.js';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'range, content-type',
  'access-control-expose-headers': 'content-length, content-range, content-disposition',
};

/** Four megabytes a read: enough to be quick, small enough to hold. */
const CHUNK = 4_000_000;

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

const suffixOf = (kind) => (kind === 'audio' ? '.m4a' : '.mp4');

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === '/' || url.pathname === '/health') {
      return json({
        ok: true,
        what: 'YouTube downloader for the Chrome extension',
        routes: ['/api/info?v=ID', '/api/file?v=ID&kind=plain|video|audio', '/api/thumb?v=ID'],
        browser: Boolean(env.BROWSER),
      });
    }

    if (url.pathname === '/api/thumb') {
      const wanted = videoId(url.searchParams.get('v') ?? url.searchParams.get('url') ?? '');
      if (!wanted) return json({ ok: false, error: 'לא זוהה קישור ליוטיוב' }, 400);
      const picture = await thumbnail(wanted);
      if (!picture) return json({ ok: false, error: 'לא נמצאה תמונה לסרטון' }, 404);
      return picture;
    }

    if (url.pathname !== '/api/info' && url.pathname !== '/api/file') {
      return json({ ok: false, error: 'not found' }, 404);
    }

    const id = videoId(url.searchParams.get('v') ?? url.searchParams.get('url') ?? '');
    if (!id) return json({ ok: false, error: 'לא זוהה קישור ליוטיוב' }, 400);

    const handle = await openPlayer(env, id);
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

    if (url.pathname === '/api/info') {
      try {
        const sizes = {};
        for (const [kind, file] of Object.entries(handle.files)) {
          sizes[kind] = file.bytes || (await sizeOf(handle.page, file));
        }
        const title = String(handle.title ?? '');
        const author = String(handle.author ?? '');
        const files = {};
        for (const [kind, file] of Object.entries(handle.files)) {
          const bytes = sizes[kind] ?? 0;
          files[kind] = {
            kind,
            label: file.label,
            height: file.height,
            width: file.width,
            bytes,
            seconds: Number(handle.seconds ?? 0),
            url: `${url.origin}/api/file?v=${id}&kind=${kind}`,
            file: fileName(title, author, suffixOf(kind)),
          };
        }
        return json({
          ok: true,
          id,
          title,
          author,
          seconds: Number(handle.seconds ?? 0),
          thumb: String(handle.thumb ?? ''),
          files,
        });
      } finally {
        await closePlayer(handle);
      }
    }

    // The file itself: read in ranges from the page that resolved it, and
    // streamed out as one download, so Chrome shows real progress.
    const kind = ['plain', 'video', 'audio'].includes(url.searchParams.get('kind'))
      ? url.searchParams.get('kind')
      : 'plain';
    const file = handle.files[kind];
    if (!file) {
      await closePlayer(handle);
      return json({ ok: false, error: 'לקובץ הזה אין גרסה כזו' }, 404);
    }

    let total = 0;
    try {
      total = await sizeOf(handle.page, file);
    } catch {
      total = file.bytes;
    }
    if (!total) {
      await closePlayer(handle);
      return json({ ok: false, error: 'לא הצלחתי לקרוא את גודל הקובץ' }, 502);
    }

    const asked = rangeOf(request.headers.get('range'), total);
    const start = asked?.start ?? 0;
    const end = asked?.end ?? total - 1;
    const name = fileName(handle.title, handle.author, suffixOf(kind));
    let at = start;
    let closed = false;
    const finish = async () => {
      if (closed) return;
      closed = true;
      await closePlayer(handle);
    };

    const stream = new ReadableStream({
      async pull(controller) {
        if (at > end) {
          controller.close();
          await finish();
          return;
        }
        const stop = Math.min(end, at + CHUNK - 1);
        try {
          touch(handle);
          const bytes = await readRange(handle.page, file.url, at, stop);
          at = stop + 1;
          controller.enqueue(bytes);
        } catch (err) {
          controller.error(err);
          await finish();
        }
      },
      async cancel() {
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
