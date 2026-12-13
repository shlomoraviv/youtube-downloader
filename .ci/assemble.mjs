import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

const WORK = '/tmp/film';
mkdirSync(join(WORK, 'norm'), { recursive: true });

const segments = JSON.parse(readFileSync('.ci/segments.json', 'utf8'));
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
const durationOf = (file) =>
  Number(
    execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
    ])
      .toString()
      .trim(),
  );

const done = [];
for (const seg of segments) {
  const raw = join(WORK, 'raw', `${seg.id}.mp4`);
  if (!existsSync(raw) || statSync(raw).size < 20000) {
    console.log(`-- missing ${seg.id}`);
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
  const real = durationOf(norm);
  console.log(`++ ${seg.id} ${real.toFixed(1)}s`);
  done.push({ ...seg, file: norm, duration: real });
}

if (!done.length) {
  console.log('nothing to assemble');
  process.exit(1);
}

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
    const start = Math.min(offset + from * scale, offset + seg.duration - 0.5);
    const end = Math.min(offset + to * scale, offset + seg.duration - 0.1);
    if (end <= start) continue;
    n += 1;
    srt.push(`${n}\n${stamp(start)} --> ${stamp(end)}\n${text}\n`);
  }
  offset += seg.duration;
}
writeFileSync(join(WORK, 'subs.srt'), srt.join('\n'), 'utf8');
console.log(`cues: ${n}`);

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
  '-metadata', 'title=אומנויות לחימה סיניות - מבחר הדגמות',
  '-movflags', '+faststart',
  join(WORK, 'film.mp4'),
]);

const total = durationOf(join(WORK, 'film.mp4'));
const size = statSync(join(WORK, 'film.mp4')).size;
console.log(`FILM ${total.toFixed(1)}s ${(size / 1048576).toFixed(1)}MB segments=${done.length} cues=${n}`);
