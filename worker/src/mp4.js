/**
 * Cut the sound out of a progressive MP4, with no ffmpeg and no dependencies.
 *
 * YouTube's progressive file (itag 18) holds one AVC track and one AAC track in
 * a single `mdat`. Pulling the audio out means: read the audio track's sample
 * tables, copy its samples in order into a new `mdat`, and write a new `moov`
 * whose single track points at them. Everything else (codec description,
 * durations, channel layout) is copied from the original, so the result is a
 * normal M4A that players and phones open without complaint.
 *
 * The 48 MB cap in the Worker comes from doing this in memory inside a request.
 */

const SAMPLES_PER_CHUNK = 32;

const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
const four = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

/** Top-level children of one container, as offsets into the whole buffer. */
function children(bytes, start, end) {
  const out = [];
  let at = start;
  while (at + 8 <= end) {
    let size = u32(bytes, at);
    const type = four(bytes, at + 4);
    let head = 8;
    if (size === 1) {
      size = u64(bytes, at + 8);
      head = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < head || at + size > end) break;
    out.push({ type, start: at, size, body: at + head, end: at + size });
    at += size;
  }
  return out;
}

const pick = (list, type) => list.find((node) => node.type === type);

function child(bytes, parent, type) {
  if (!parent) return null;
  return pick(children(bytes, parent.body, parent.end), type);
}

function box(type, ...parts) {
  const size = 8 + parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  out[0] = (size >>> 24) & 255;
  out[1] = (size >>> 16) & 255;
  out[2] = (size >>> 8) & 255;
  out[3] = size & 255;
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const copy = (bytes, node) => bytes.slice(node.start, node.end);

function writeDuration(target, at, version, is64, value) {
  if (version === 1 && is64) {
    const high = Math.floor(value / 4294967296);
    const low = value >>> 0;
    target[at] = (high >>> 24) & 255;
    target[at + 1] = (high >>> 16) & 255;
    target[at + 2] = (high >>> 8) & 255;
    target[at + 3] = high & 255;
    target[at + 4] = (low >>> 24) & 255;
    target[at + 5] = (low >>> 16) & 255;
    target[at + 6] = (low >>> 8) & 255;
    target[at + 7] = low & 255;
    return;
  }
  target[at] = (value >>> 24) & 255;
  target[at + 1] = (value >>> 16) & 255;
  target[at + 2] = (value >>> 8) & 255;
  target[at + 3] = value & 255;
}

/** Sample tables of one track. */
function tables(bytes, stbl) {
  const kids = children(bytes, stbl.body, stbl.end);
  const stsd = pick(kids, 'stsd');
  const stts = pick(kids, 'stts');
  const stsc = pick(kids, 'stsc');
  const stsz = pick(kids, 'stsz');
  const stco = pick(kids, 'stco');
  const co64 = pick(kids, 'co64');
  if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) {
    throw new Error('טבלאות הדגימה של השמע חסרות');
  }

  const timing = [];
  const timingCount = u32(bytes, stts.body + 4);
  let samples = 0;
  let duration = 0;
  for (let i = 0; i < timingCount; i += 1) {
    const at = stts.body + 8 + i * 8;
    const count = u32(bytes, at);
    const delta = u32(bytes, at + 4);
    timing.push({ count, delta });
    samples += count;
    duration += count * delta;
  }

  const constantSize = u32(bytes, stsz.body + 4);
  const sampleCount = u32(bytes, stsz.body + 8);
  const sizes = new Uint32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    sizes[i] = constantSize || u32(bytes, stsz.body + 12 + i * 4);
  }

  const scEntries = [];
  const scCount = u32(bytes, stsc.body + 4);
  for (let i = 0; i < scCount; i += 1) {
    const at = stsc.body + 8 + i * 12;
    scEntries.push({
      firstChunk: u32(bytes, at),
      perChunk: u32(bytes, at + 4),
      description: u32(bytes, at + 8),
    });
  }

  const offsetCount = u32(bytes, (stco ?? co64).body + 4);
  const offsets = new Array(offsetCount);
  for (let i = 0; i < offsetCount; i += 1) {
    offsets[i] = stco ? u32(bytes, stco.body + 8 + i * 4) : u64(bytes, co64.body + 8 + i * 8);
  }

  const perChunk = (chunk) => {
    let value = scEntries[0]?.perChunk ?? 0;
    for (const entry of scEntries) if (chunk >= entry.firstChunk) value = entry.perChunk;
    return value;
  };

  return { stsd, timing, samples, duration, sizes, offsets, perChunk };
}

/**
 * @param {Uint8Array} bytes a progressive MP4
 * @returns {Uint8Array} an M4A holding only the original audio track
 */
export function extractAudioTrack(bytes) {
  const top = children(bytes, 0, bytes.length);
  const ftyp = pick(top, 'ftyp');
  const moov = pick(top, 'moov');
  if (!ftyp || !moov) throw new Error('הקובץ אינו MP4 תקין');

  const moovKids = children(bytes, moov.body, moov.end);
  const mvhd = pick(moovKids, 'mvhd');
  const traks = moovKids.filter((node) => node.type === 'trak');
  let audio = null;
  let audioTrak = null;
  for (const trak of traks) {
    const mdia = child(bytes, trak, 'mdia');
    const hdlr = child(bytes, mdia, 'hdlr');
    if (hdlr && four(bytes, hdlr.body + 8).trim() === 'soun') {
      audioTrak = trak;
      audio = {
        mdia,
        mdhd: child(bytes, mdia, 'mdhd'),
        hdlr,
        minf: child(bytes, mdia, 'minf'),
        stbl: child(bytes, child(bytes, mdia, 'minf'), 'stbl'),
      };
      break;
    }
  }
  if (!audioTrak || !audio) throw new Error('לא נמצא פס קול בקובץ');

  const stbl = audio.stbl;
  const info = tables(bytes, stbl);
  if (!info.samples) throw new Error('פס הקול ריק');

  // 1. gather the samples in playback order
  const chunks = [];
  let sample = 0;
  for (let c = 0; c < info.offsets.length && sample < info.samples; c += 1) {
    let at = info.offsets[c];
    const count = info.perChunk(c + 1);
    const group = [];
    for (let i = 0; i < count && sample < info.samples; i += 1) {
      const size = info.sizes[sample];
      group.push({ offset: at, size });
      at += size;
      sample += 1;
    }
    if (group.length) chunks.push(group);
  }
  if (!sample) throw new Error('לא נמצאו דגימות שמע');

  const total = info.sizes.reduce((sum, size) => sum + size, 0);
  const payload = new Uint8Array(total);
  let at = 0;
  for (const group of chunks) {
    for (const piece of group) {
      payload.set(bytes.subarray(piece.offset, piece.offset + piece.size), at);
      at += piece.size;
    }
  }

  // 2. new sample tables: the samples are re-grouped into chunks of 32, so the
  //    offsets are simply the running sum of the sizes
  const starts = [];
  let running = 0;
  let counted = 0;
  while (counted < info.samples) {
    starts.push(running);
    for (let i = 0; i < SAMPLES_PER_CHUNK && counted < info.samples; i += 1) {
      running += info.sizes[counted];
      counted += 1;
    }
  }

  const fullChunks = Math.floor(info.samples / SAMPLES_PER_CHUNK);
  const remainder = info.samples % SAMPLES_PER_CHUNK;
  const stscEntries = remainder ? 2 : 1;
  const stscBody = new Uint8Array(8 + 12 * stscEntries);
  const scView = new DataView(stscBody.buffer);
  scView.setUint32(4, stscEntries);
  scView.setUint32(8, 1);
  scView.setUint32(12, SAMPLES_PER_CHUNK);
  scView.setUint32(16, 1);
  if (remainder) {
    scView.setUint32(20, fullChunks + 1);
    scView.setUint32(24, remainder);
    scView.setUint32(28, 1);
  }

  const stcoBody = new Uint8Array(8 + 4 * starts.length);
  const coView = new DataView(stcoBody.buffer);
  coView.setUint32(4, starts.length);

  const stsdCopy = copy(bytes, info.stsd);
  const sttsCopy = copy(bytes, pick(children(bytes, stbl.body, stbl.end), 'stts'));
  const stszCopy = copy(bytes, pick(children(bytes, stbl.body, stbl.end), 'stsz'));

  // 3. durations, converted into the movie timescale where needed
  const mvhdVersion = bytes[mvhd.body];
  const mvhdTimescale = mvhdVersion === 1 ? u32(bytes, mvhd.body + 20) : u32(bytes, mvhd.body + 12);
  const mdhdVersion = bytes[audio.mdhd.body];
  const mdhdTimescale = mdhdVersion === 1 ? u32(bytes, audio.mdhd.body + 20) : u32(bytes, audio.mdhd.body + 12);
  const seconds = mdhdTimescale ? info.duration / mdhdTimescale : 0;
  const movieDuration = Math.round(seconds * (mvhdTimescale || 1000));

  const mvhdCopy = copy(bytes, mvhd);
  if (mvhdVersion === 1) writeDuration(mvhdCopy, 8 + 24, 1, true, movieDuration);
  else writeDuration(mvhdCopy, 8 + 16, 0, false, movieDuration);

  const trakKids = children(bytes, audioTrak.body, audioTrak.end);
  const tkhd = pick(trakKids, 'tkhd');
  const tkhdCopy = copy(bytes, tkhd);
  const tkhdVersion = bytes[tkhd.body];
  if (tkhdVersion === 1) writeDuration(tkhdCopy, 8 + 28, 1, true, movieDuration);
  else writeDuration(tkhdCopy, 8 + 20, 0, false, movieDuration);

  const mdhdCopy = copy(bytes, audio.mdhd);
  if (mdhdVersion === 1) writeDuration(mdhdCopy, 8 + 24, 1, true, info.duration);
  else writeDuration(mdhdCopy, 8 + 16, 0, false, info.duration);

  const hdlrCopy = copy(bytes, audio.hdlr);
  const minfKids = children(bytes, audio.minf.body, audio.minf.end);
  const smhd = pick(minfKids, 'smhd');
  const dinf = pick(minfKids, 'dinf');
  const smhdCopy = copy(bytes, smhd);
  const dinfCopy = copy(bytes, dinf);
  const ftypCopy = copy(bytes, ftyp);

  // 4. the moov is written twice: the first pass measures it, the second one
  //    fills in offsets that depend on its own size
  const build = (firstOffset) => {
    for (let i = 0; i < starts.length; i += 1) coView.setUint32(8 + i * 4, firstOffset + starts[i]);
    const stblNew = box('stbl', stsdCopy, sttsCopy, box('stsc', stscBody), stszCopy, box('stco', stcoBody));
    const minfNew = box('minf', smhdCopy, dinfCopy, stblNew);
    const mdiaNew = box('mdia', mdhdCopy, hdlrCopy, minfNew);
    const trakNew = box('trak', tkhdCopy, mdiaNew);
    return box('moov', mvhdCopy, trakNew);
  };

  const measured = build(0);
  const mdatStart = ftypCopy.length + measured.length;
  const moovNew = build(mdatStart + 8);

  const mdatHeader = new Uint8Array(8);
  const mdatSize = payload.length + 8;
  new DataView(mdatHeader.buffer).setUint32(0, mdatSize);
  mdatHeader.set([0x6d, 0x64, 0x61, 0x74], 4);

  const out = new Uint8Array(ftypCopy.length + moovNew.length + mdatSize);
  out.set(ftypCopy, 0);
  out.set(moovNew, ftypCopy.length);
  out.set(mdatHeader, ftypCopy.length + moovNew.length);
  out.set(payload, ftypCopy.length + moovNew.length + 8);
  return out;
}
