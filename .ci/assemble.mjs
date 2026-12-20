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

// A cue is read in a few seconds, so each one gets its own moment on screen
// instead of being stretched across a whole demo: a title card, then the notes
// evenly spaced with breathing room between them.
let offset = 0;
let n = 0;
const srt = [];
const push = (from, to, text) => {
  const start = offset + from;
  const end = offset + to;
  if (end - start < 0.8) return;
  n += 1;
  srt.push(`${n}\n${stamp(start)} --> ${stamp(end)}\n${text}\n`);
};
for (const seg of done) {
  const lead = Math.min(5.5, seg.duration * 0.12);
  push(0.3, lead, `· ${seg.title} ·`);
  const step = Math.max(seg.duration - lead - 0.5, 1) / seg.cues.length;
  const show = Math.min(7.5, Math.max(2.2, step * 0.8));
  seg.cues.forEach(([, , text], i) => {
    const from = lead + i * step;
    push(from, Math.min(from + show, seg.duration - 0.3), text);
  });
  offset += seg.duration;
}
const srtText = srt.join('\n');
writeFileSync(join(WORK, 'subs.srt'), srtText, 'utf8');
writeFileSync(
  join(WORK, 'subs.vtt'),
  'WEBVTT\n\n' + srtText.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2'),
  'utf8',
);
{
  let pos = 0;
  const chapters = done.map((seg) => {
    const ch = { id: seg.id, title: seg.title, start: Number(pos.toFixed(3)), duration: Number(seg.duration.toFixed(3)) };
    pos += seg.duration;
    return ch;
  });
  writeFileSync(join(WORK, 'chapters.json'), JSON.stringify(chapters, null, 2), 'utf8');
}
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
  '-metadata', 'title=ברוס לי - אגדת הדרקון: קדימונים, ראיונות וקטעי ארכיון',
  '-movflags', '+faststart',
  join(WORK, 'film.mp4'),
]);

const total = durationOf(join(WORK, 'film.mp4'));
const size = statSync(join(WORK, 'film.mp4')).size;
console.log(`FILM ${total.toFixed(1)}s ${(size / 1048576).toFixed(1)}MB segments=${done.length} cues=${n}`);
