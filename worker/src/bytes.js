/**
 * Reading one file back, a window at a time.
 *
 * YouTube does not answer the window it was asked for. A request for bytes
 * 5000000-… can come back as the window that starts at 4194304, a request for
 * two megabytes can come back as one, and a read that hits its cap answers
 * 403. Placing each answer at the offset that was *requested* therefore writes
 * the file out of order — which is a file that plays until the player wants its
 * index, reports a length that is not its own, and dies when the bar is
 * dragged. Every window is placed by the offset its own `content-range` names,
 * and trimmed to exactly the bytes that were asked for, so the download is the
 * file and nothing else.
 */

const joinAll = (parts) => {
  if (parts.length === 1) return parts[0];
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
};

/**
 * `read(url, from, to)` resolves to `{ bytes, start, total }`, where `start` is
 * the offset the answer really begins at and `total` the length of the whole
 * file as the address reports it (0 when it does not say).
 */
export function createReader({ urls, read }) {
  let address = 0;
  let knownTotal = 0;

  /**
   * One read, from whichever address still answers. A read that comes back
   * after the byte it was asked for is a gap, not data, and the next address
   * gets the turn instead.
   */
  const readAt = async (at, to) => {
    let lastError = null;
    for (let turn = 0; turn < urls.length; turn += 1) {
      const index = (address + turn) % urls.length;
      try {
        const answer = await read(urls[index], at, to);
        if (!answer.bytes.length) throw new Error('תשובה ריקה מיוטיוב');
        if (answer.total > 0) knownTotal = answer.total;
        if (answer.start > at) throw new Error('התשובה התחילה אחרי הבייט המבוקש');
        const placed = answer.start === at ? answer.bytes : answer.bytes.subarray(at - answer.start);
        // A window placed past the end of its own answer is empty, and an empty
        // window is a failed read — not the end of the file. Without this a
        // wrong placement quietly turned into a download that stopped early.
        if (!placed.length) throw new Error('תשובה ריקה מהחלון המבוקש');
        address = index;
        return placed;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError ?? new Error('לא הצלחתי לקרוא את הקובץ');
  };

  /** Exactly the bytes asked for, filled from as many reads as it takes. */
  const readChunk = async (from, to) => {
    const parts = [];
    let at = from;
    let rounds = 0;
    while (at <= to) {
      // The address may know the file ended before the window did.
      if (knownTotal && at >= knownTotal) break;
      let piece = await readAt(at, to);
      const room = to - at + 1;
      if (piece.length > room) piece = piece.subarray(0, room);
      if (!piece.length) break;
      parts.push(piece);
      at += piece.length;
      rounds += 1;
      if (rounds > 4096) throw new Error('הקריאה לא התקדמה');
    }
    // A window that came back short is a broken read, unless the file itself
    // ends there. Answering it with fewer bytes would be a file that plays and
    // then stops, which is worse than an error the viewer can retry.
    if (at <= to && !(knownTotal && at >= knownTotal)) {
      throw new Error(`החלון ${from}-${to} נקטע ב-${at}`);
    }
    return joinAll(parts);
  };

  return { readChunk, known: () => knownTotal };
}
