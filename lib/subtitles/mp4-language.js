// The language of a track inside an .mp4, set in place. It is two bytes in the track's "mdhd"
// box (three letters of five bits each), so nothing else in the file moves or changes.
import fs from "node:fs/promises";

const CONTAINERS = new Set(["moov", "trak", "mdia"]);
const UNKNOWN = new Set([0, 0x55c4]); // nothing, "und"

const pack = code => [...code].reduce((bits, letter) => (bits << 5) | (letter.charCodeAt(0) - 0x60), 0);

async function read(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new Error("the .mp4 ends too early");
  return buffer;
}

/** The boxes between two positions, those inside the containers too: calls visit(type, body, end, track). */
async function walk(handle, from, to, visit, track = null) {
  for (let at = from; at + 8 <= to;) {
    const head = await read(handle, at, 8);
    const type = head.toString("latin1", 4, 8);
    let size = head.readUInt32BE(0);
    let body = at + 8;
    if (size === 1) {
      size = Number((await read(handle, body, 8)).readBigUInt64BE());
      body += 8;
    } else if (size === 0) size = to - at; // up to the end
    const end = at + size;
    if (end < body || end > to) throw new Error("the .mp4 isn't laid out as expected");
    const inside = type === "trak" ? {} : track;
    await visit(type, body, end, inside);
    if (CONTAINERS.has(type)) await walk(handle, body, end, visit, inside);
    at = end;
  }
}

/** Where each track's language is: track id -> { position, value, extended }. */
async function languagesOf(handle) {
  const tracks = [];
  await walk(handle, 0, (await handle.stat()).size, async (type, body, end, track) => {
    if (type === "trak") tracks.push(track);
    if (!track || !["tkhd", "mdhd", "elng"].includes(type)) return;
    if (type === "elng") track.extended = true;
    else {
      const long = (await read(handle, body, 1))[0] === 1; // version 1 has 64-bit times
      if (type === "tkhd") track.id = (await read(handle, body + (long ? 20 : 12), 4)).readUInt32BE();
      else {
        track.position = body + (long ? 32 : 20);
        if (track.position + 2 > end) throw new Error("the .mp4 isn't laid out as expected");
        track.value = (await read(handle, track.position, 2)).readUInt16BE();
      }
    }
  });
  return new Map(tracks.map(t => [t.id, t]));
}

/** Set the language ("eng") of tracks that have none, by their ids. All are checked before anything is written. */
export async function setMp4Language(file, ids, code) {
  const handle = await fs.open(file, "r+");
  try {
    const tracks = await languagesOf(handle);
    const wanted = ids.map(id => tracks.get(id));
    if (wanted.some(t => !t?.position || t.extended || !UNKNOWN.has(t.value))) throw new Error("a track isn't as expected; nothing was changed");
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16BE(pack(code));
    for (const { position } of wanted) await handle.write(bytes, 0, 2, position);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
