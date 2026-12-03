/* The whole interface: resolve a link, then hand the file to Chrome's downloader. */

const DEFAULT_SERVER = 'https://video-dl.master-bot.workers.dev';

// The page also opens on its own, which makes it easy to show the design
// without installing anything: the Chrome-only calls are simply skipped.
const inChrome = typeof chrome !== 'undefined' && Boolean(chrome.downloads) && Boolean(chrome.storage);
const store = {
  get: async (keys) => (inChrome ? chrome.storage.local.get(keys) : {}),
  set: async (value) => {
    if (inChrome) await chrome.storage.local.set(value);
  },
};

// The toolbar button opens this page in a window of its own, so that a click
// anywhere else on the screen cannot close it while a download is running.
const inWindow = new URLSearchParams(location.search).get('window') === '1';
if (inWindow) document.body.classList.add('window');

const el = (id) => document.getElementById(id);
const statusEl = el('status');
const card = el('card');
const empty = el('empty');
const progress = el('progress');
const bar = el('bar');
const progressText = el('progress-text');

let server = DEFAULT_SERVER;
let current = null;
let watched = 0;

const setStatus = (text, kind = '') => {
  statusEl.textContent = text;
  statusEl.className = `status ${kind}`.trim();
};

const human = (bytes) => {
  if (!bytes) return '';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
};

const clock = (seconds) => {
  const total = Number(seconds) || 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
};

/** A watch URL, a share URL or a bare id — the server accepts all three. */
const videoId = (text) => {
  const raw = String(text || '').trim();
  if (/^[\w-]{11}$/.test(raw)) return raw;
  const patterns = [/[?&]v=([\w-]{11})/, /youtu\.be\/([\w-]{11})/, /\/shorts\/([\w-]{11})/, /\/embed\/([\w-]{11})/, /\/live\/([\w-]{11})/];
  for (const pattern of patterns) {
    const found = raw.match(pattern);
    if (found) return found[1];
  }
  return '';
};

async function api(path) {
  const res = await fetch(`${server}${path}`, { cache: 'no-store' });
  const data = await res.json().catch(() => null);
  if (!data) throw new Error('השרת החזיר תשובה לא צפויה');
  if (!res.ok || data.ok === false) {
    const why = data.detail ? ` - ${data.detail}` : '';
    throw new Error(`${data.error || 'השרת לא הצליח להביא את הסרטון'}${why}`);
  }
  return data;
}

function showProgress(downloadId) {
  progress.classList.remove('hidden');
  bar.style.width = '0%';
  progressText.textContent = 'מוריד…';
  watched = downloadId;
}

function clearProgress() {
  progress.classList.add('hidden');
  watched = 0;
}

if (inChrome) chrome.downloads.onChanged.addListener((delta) => {
  if (!watched || delta.id !== watched) return;
  if (delta.state?.current === 'complete') {
    bar.style.width = '100%';
    progressText.textContent = 'ההורדה הושלמה';
    setStatus('הקובץ נשמר בתיקיית ההורדות', 'ok');
    setTimeout(clearProgress, 1600);
    return;
  }
  if (delta.state?.current === 'interrupted') {
    progressText.textContent = 'ההורדה נכשלה';
    setStatus('ההורדה נכשלה - נסה שוב', 'error');
    setTimeout(clearProgress, 2000);
  }
});

// Chrome reports progress through polling, since onChanged carries no bytes.
setInterval(async () => {
  if (!watched || !inChrome) return;
  try {
    const [item] = await chrome.downloads.search({ id: watched });
    if (!item || !item.totalBytes) return;
    const percent = Math.min(100, Math.round((item.bytesReceived / item.totalBytes) * 100));
    bar.style.width = `${percent}%`;
    if (item.state === 'in_progress') {
      progressText.textContent = `${percent}% · ${human(item.bytesReceived)} מתוך ${human(item.totalBytes)}`;
    }
  } catch {
    /* the window may be closing */
  }
}, 400);

/** Turns each button off when the server has no such file for this video. */
function armButtons(files = {}) {
  el('video').disabled = !files.plain && !files.video;
  el('audio').disabled = !files.audio;
  el('hd').disabled = !files.video;
  el('hd').style.display = files.video ? '' : 'none';
}

async function download(mode) {
  if (!current) return;
  if (!inChrome) {
    setStatus('בתצוגה מקדימה אין הורדה - התקן את התוסף לכך', 'error');
    return;
  }
  const file = current.files?.[mode];
  if (!file) return;
  const what = mode === 'audio' ? 'השמע' : mode === 'video' ? 'הווידאו באיכות גבוהה' : 'הווידאו';
  setStatus(`מכין את ${what}…`);
  armButtons({});
  try {
    const url = file.url || `${server}/api/file?v=${encodeURIComponent(current.id)}&kind=${mode}`;
    const suffix = mode === 'audio' ? 'm4a' : 'mp4';
    const name = file.file || `${current.title}.${suffix}`;
    const id = await chrome.downloads.download({ url, filename: name, saveAs: false });
    showProgress(id);
    setStatus('ההורדה רצה…');
  } catch (err) {
    setStatus(String(err.message || err), 'error');
  } finally {
    armButtons(current.files);
  }
}

function render(info) {
  current = info;
  const files = info.files ?? {};
  const withSound = files.plain ?? null;
  const better = files.video ?? null;

  el('thumb').src = info.thumb || '';
  el('title').textContent = info.title || 'סרטון';
  const bits = [info.author, clock(info.seconds)].filter(Boolean);
  el('meta').textContent = bits.join(' · ');
  // the badge shows the best picture that is on offer, since that is what the
  // high quality button brings
  el('quality').textContent = better?.label || withSound?.label || '';

  el('video-note').textContent = withSound
    ? `${withSound.label} · ${human(withSound.bytes) || 'MP4 עם קול'}`
    : better
      ? 'יש רק גרסה בלי קול'
      : 'אין וידאו לסרטון הזה';
  el('audio-note').textContent = files.audio ? `M4A · ${human(files.audio.bytes) || 'קל וקטן'}` : 'אין שמע לסרטון הזה';
  el('hd-note').textContent = better
    ? `${better.label} · ${human(better.bytes) || 'כבד'} · בלי קול, לאיחוד עם השמע`
    : '';
  armButtons(files);

  card.classList.remove('hidden');
  empty.classList.add('hidden');
  clearProgress();
}

async function resolve(text) {
  const id = videoId(text);
  if (!id) {
    setStatus('זה לא נראה כמו קישור ליוטיוב', 'error');
    card.classList.add('hidden');
    empty.classList.remove('hidden');
    return;
  }
  setStatus('בודק את הסרטון…');
  el('go').disabled = true;
  try {
    const info = await api(`/api/info?v=${encodeURIComponent(id)}`);
    render(info);
    setStatus('');
  } catch (err) {
    card.classList.add('hidden');
    empty.classList.remove('hidden');
    setStatus(String(err.message || err), 'error');
  } finally {
    el('go').disabled = false;
  }
}

el('form').addEventListener('submit', (event) => {
  event.preventDefault();
  resolve(el('link').value);
});

el('paste').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      el('link').value = text.trim();
      resolve(text);
    }
  } catch {
    setStatus('לא הצלחתי לקרוא מהלוח - הדבק ידנית', 'error');
  }
});

el('video').addEventListener('click', () => {
  const key = current?.files?.plain ? 'plain' : 'video';
  download(key);
});
el('hd').addEventListener('click', () => download('video'));
el('audio').addEventListener('click', () => download('audio'));

el('advanced-toggle').addEventListener('click', () => {
  el('advanced').classList.toggle('hidden');
});

el('server').addEventListener('change', async () => {
  const value = el('server').value.trim().replace(/\/+$/, '');
  server = value || DEFAULT_SERVER;
  await store.set({ server });
  setStatus('הכתובת נשמרה', 'ok');
});

(async () => {
  const saved = await store.get(['server', 'lastLink']);
  if (saved.server) server = saved.server;
  el('server').value = server;
  if (saved.lastLink) {
    el('link').value = saved.lastLink;
    resolve(saved.lastLink);
  }
  el('link').focus();
})();

el('link').addEventListener('change', () => {
  store.set({ lastLink: el('link').value.trim() });
});
