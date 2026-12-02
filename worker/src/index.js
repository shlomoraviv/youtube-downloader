/**
 * A YouTube downloader that runs entirely on Cloudflare.
 *
 * The extension never talks to YouTube: a kosher filter blocks both
 * `youtube.com` and `googlevideo.com`, while this Worker's own hostname is
 * reachable. So the Worker asks YouTube's player API for a stream (with
 * Cloudflare's egress, which YouTube does not answer with "confirm you're not a
 * bot"), and relays the bytes back.
 *
 * The one stream YouTube still hands out as a single file with both picture and
 * sound is the progressive MP4 (itag 18). Every adaptive stream is answered
 * with 403 unless the caller carries a proof-of-origin token, and its byte
 * window closes after a few megabytes, so a muxed 720p/1080p file is not
 * something this Worker can honestly produce. Audio is therefore cut out of the
 * progressive file here, sample by sample, rather than downloaded separately.
 *
 * Routes:
 *   GET /                 landing text + a health line
 *   GET /api/info?v=ID    title, author, length, thumbnail, what can be had
 *   GET /api/file?v=ID&kind=video|audio   the file itself
 */
import { extractAudioTrack } from './mp4.js';

const CLIENTS = [
  {
    name: 'ANDROID',
    client: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      androidSdkVersion: 34,
      osName: 'Android',
      osVersion: '14',
      hl: 'he',
      gl: 'IL',
    },
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14; he_IL) gzip',
  },
  {
    name: 'IOS',
    client: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'he',
      gl: 'IL',
    },
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
  },
  {
    name: 'TVHTML5',
    client: { clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', clientVersion: '2.0', hl: 'he', gl: 'IL' },
    ua: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version',
    embed: true,
  },
  {
    name: 'MWEB',
    client: { clientName: 'MWEB', clientVersion: '2.20240726.01.00', hl: 'he', gl: 'IL' },
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  },
];

/** YouTube sometimes leaves the progressive file out of an otherwise fine answer. */
const PASSES = 3;

/** The biggest progressive file we will cut audio out of in memory. */
const AUDIO_LIMIT = 48_000_000;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'range, content-type',
  'access-control-expose-headers': 'content-length, content-range, content-disposition, x-video-title',
};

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

/**
 * The player answer plus the one file we can hand back. `playbackContext` with
 * an HTML5 preference is what makes a client include the progressive MP4 at
 * all: without it the answer holds DASH streams only.
 */
async function player(id) {
  const problems = [];
  for (let pass = 0; pass < PASSES; pass += 1) {
    for (const client of CLIENTS) {
      let body = null;
      try {
        const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': client.ua,
            'x-youtube-client-name': client.client.clientName,
            'x-youtube-client-version': client.client.clientVersion,
            'accept-language': 'he-IL,he;q=0.9',
            origin: 'https://www.youtube.com',
          },
          body: JSON.stringify({
            context: {
              client: client.client,
              ...(client.embed ? { thirdParty: { embedUrl: 'https://www.youtube.com/' } } : {}),
            },
            videoId: id,
            contentCheckOk: true,
            racyCheckOk: true,
            playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
          }),
        });
        body = await res.json().catch(() => null);
      } catch (err) {
        problems.push(`${client.name}: ${err.message}`);
        continue;
      }
      const status = body?.playabilityStatus?.status;
      if (status !== 'OK') {
        problems.push(`${client.name}: ${status ?? 'no json'} ${body?.playabilityStatus?.reason ?? ''}`.trim());
        continue;
      }
      const all = [...(body?.streamingData?.formats ?? []), ...(body?.streamingData?.adaptiveFormats ?? [])];
      const combined = all
        .filter((f) => f.url && /^video\/mp4/.test(String(f.mimeType)) && f.audioQuality)
        .sort((a, b) => Number(b.height ?? 0) - Number(a.height ?? 0));
      const pick = combined[0];
      if (!pick) {
        problems.push(`${client.name}: no progressive format (${all.length} streams)`);
        continue;
      }
      const details = body?.videoDetails ?? {};
      return {
        url: pick.url,
        itag: pick.itag,
        quality: pick.qualityLabel ?? '',
        bytes: Number(pick.contentLength ?? 0),
        ua: client.ua,
        title: String(details.title ?? ''),
        author: String(details.author ?? ''),
        seconds: Number(details.lengthSeconds ?? 0),
        thumb: (details.thumbnail?.thumbnails ?? []).at(-1)?.url ?? '',
        problems,
      };
  }
  }
  return { problems };
}

/**
 * The real size of the progressive file. The player usually omits
 * `contentLength` for it, and the extension needs the number: it decides
 * whether the sound can be cut out at all, and shows the size on the button.
 * A one-byte range request is answered with the total in `content-range`.
 */
async function sizeOf(url, ua) {
  try {
    const res = await fetch(url, { headers: { 'user-agent': ua, range: 'bytes=0-0' } });
    const range = res.headers.get('content-range') ?? '';
    const total = Number(range.split('/')[1]);
    if (Number.isFinite(total) && total > 0) return total;
    return Number(res.headers.get('content-length') ?? 0) || 0;
  } catch {
    return 0;
  }
}

/** Rejects names Windows, macOS and Android refuse to save. */
function fileName(title, author, ext) {
  const clean = (value) =>
    String(value ?? '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  const name = clean(author) ? `${clean(title)} - ${clean(author)}` : clean(title) || 'video';
  return `${name.slice(0, 110)}.${ext}`;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === '/' || url.pathname === '/health') {
      return json({
        ok: true,
        what: 'YouTube downloader for the Chrome extension',
        routes: ['/api/info?v=ID', '/api/file?v=ID&kind=video|audio'],
      });
    }

    const id = videoId(url.searchParams.get('v') ?? url.searchParams.get('url') ?? '');
    if (!id) return json({ ok: false, error: 'לא זוהה קישור ליוטיוב' }, 400);

    const got = await player(id);
    if (!got.url) {
      return json({ ok: false, id, error: 'YouTube לא הסכים למסור את הסרטון', problems: got.problems }, 502);
    }

    if (url.pathname === '/api/info') {
      const bytes = got.bytes || (await sizeOf(got.url, got.ua));
      return json({
        ok: true,
        id,
        title: got.title,
        author: got.author,
        seconds: got.seconds,
        thumb: got.thumb,
        quality: got.quality,
        bytes,
        audioLimit: AUDIO_LIMIT,
        formats: {
          video: { file: fileName(got.title, got.author, 'mp4'), size: bytes, quality: got.quality },
          audio: {
            file: fileName(got.title, got.author, 'm4a'),
            note: 'הקול מתוך אותו סרטון, ללא וידאו',
            available: bytes > 0 ? bytes <= AUDIO_LIMIT : true,
          },
        },
      });
    }

    if (url.pathname !== '/api/file') return json({ ok: false, error: 'not found' }, 404);

    const kind = url.searchParams.get('kind') === 'audio' ? 'audio' : 'video';
    const range = request.headers.get('range');
    const upstream = await fetch(got.url, {
      headers: {
        'user-agent': got.ua,
        origin: 'https://www.youtube.com',
        ...(range ? { range } : {}),
      },
    });
    if (!upstream.ok && upstream.status !== 206) {
      return json({ ok: false, error: `YouTube החזיר ${upstream.status}` }, 502);
    }

    if (kind === 'video') {
      const name = fileName(got.title, got.author, 'mp4');
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          'content-type': 'video/mp4',
          'content-length': upstream.headers.get('content-length') ?? '',
          'content-range': upstream.headers.get('content-range') ?? '',
          'accept-ranges': 'bytes',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
          'x-video-title': encodeURIComponent(got.title),
          'cache-control': 'no-store',
          ...CORS,
        },
      });
    }

    // audio: the progressive file is buffered, the sound is cut out of it, and
    // the result goes back as a plain M4A
    const size = Number(upstream.headers.get('content-length') ?? got.bytes ?? 0);
    if (size > AUDIO_LIMIT) {
      return json(
        {
          ok: false,
          error: 'הסרטון ארוך מדי כדי לחלץ ממנו שמע (מעל 48MB). הורד אותו כווידאו.',
        },
        413,
      );
    }
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    let audio;
    try {
      audio = extractAudioTrack(bytes);
    } catch (err) {
      return json({ ok: false, error: `חילוץ השמע נכשל: ${err.message}` }, 500);
    }
    const name = fileName(got.title, got.author, 'm4a');
    return new Response(audio, {
      headers: {
        'content-type': 'audio/mp4',
        'content-length': String(audio.length),
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'x-video-title': encodeURIComponent(got.title),
        'cache-control': 'no-store',
        ...CORS,
      },
    });
  },
};
