import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

const PROXY = 'socks5://127.0.0.1:40000';
const WORK = '/tmp/film';
mkdirSync(join(WORK, 'raw'), { recursive: true });
mkdirSync(join(WORK, 'norm'), { recursive: true });

const segments = JSON.parse(readFileSync('.ci/segments.json', 'utf8'));
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
const probeDuration = (file) => {
  const out = execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
  ]).toString().trim();
  return Number(out);
};

const done = [];
for (const [index, seg] of segments.entries()) {
  const raw = join(WORK, 'raw', `${seg.id}.mp4`);
  console.log(`\n===== [${index + 1}/${segments.length}] ${seg.id} — ${seg.title}`);
  if (!existsSync(raw) || statSync(raw).size < 20000) {
    try {
      run('yt-dlp', [
        '--proxy', PROXY,
        '--no-warnings', '--no-playlist', '--retries', '5', '--fragment-retries', '10',
        '-N', '4',
        '-f', 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720]/b',
        '--merge-output-format', 'mp4',
        '--write-thumbnail', '--convert-thumbnails', 'jpg',
        '-o', raw,
        `https://www.youtube.com/watch?v=${seg.id}`,
      ]);
    } catch (err) {
      console.log(`!! ${seg.id} failed: ${String(err.message).slice(0, 200)}`);
      continue;
    }
  }
  if (!existsSync(raw)) {
    console.log(`!! ${seg.id} produced no file`);
    continue;
  }
  const duration = probeDuration(raw);
  if (!(duration > 5)) {
    console.log(`!! ${seg.id} duration ${duration}`);
    continue;
  }

  const norm = join(WORK, 'norm', `${String(done.length).padStart(2, '0')}.mp4`);
  run('ffmpeg', [
    '-y', '-v', 'error', '-i', raw,
    '-vf', 'scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2,fps=30,setsar=1',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '96k',
    '-movflags', '+faststart', norm,
  ]);
  const real = probeDuration(norm);
  console.log(`   ok ${real.toFixed(1)}s`);
  done.push({ ...seg, file: norm, duration: real });
}

if (!done.length) {
  console.log('nothing downloaded');
  process.exit(1);
}

// Global subtitle file: each segment's cues are laid out on a 50 second
// template and stretched over the real length of that segment.
const stamp = (total) => {
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const ms = Math.round((total - Math.floor(total)) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
};

let offset = 0;
let n = 0;
const srt = [];
for (const seg of done) {
  const scale = seg.duration / 50;
  for (const [from, to, text] of seg.cues) {
    const start = Math.min(offset + from * scale, offset + seg.duration - 0.4);
    const end = Math.min(offset + to * scale, offset + seg.duration - 0.1);
    if (end <= start) continue;
    n += 1;
    srt.push(`${n}\n${stamp(start)} --> ${stamp(end)}\n${text}\n`);
  }
  offset += seg.duration;
}
writeFileSync(join(WORK, 'subs.srt'), srt.join('\n'), 'utf8');
console.log(`\nsubtitle cues: ${n}`);

writeFileSync(
  join(WORK, 'list.txt'),
  done.map((seg) => `file '${seg.file}'`).join('\n') + '\n',
  'utf8',
);
run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', join(WORK, 'list.txt'), '-c', 'copy', join(WORK, 'joined.mp4')]);

run('ffmpeg', [
  '-y', '-v', 'error',
  '-i', join(WORK, 'joined.mp4'),
  '-i', join(WORK, 'subs.srt'),
  '-map', '0:v', '-map', '0:a', '-map', '1:0',
  '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'mov_text',
  '-metadata:s:s:0', 'language=heb',
  '-metadata:s:s:0', 'title=עברית',
  '-metadata', 'title=אומנויות לחימה סיניות — מבחר הדגמות',
  '-movflags', '+faststart',
  join(WORK, 'film.mp4'),
]);

const total = probeDuration(join(WORK, 'film.mp4'));
const size = statSync(join(WORK, 'film.mp4')).size;
console.log(`FILM ${total.toFixed(1)}s ${(size / 1048576).toFixed(1)}MB segments=${done.length} cues=${n}`);
