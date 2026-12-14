// Fit a subtitle's timing to a video with ffsubsync, and judge whether the result looks right.
import { spawn } from "node:child_process";
import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";

const FFSUBSYNC_BIN = process.env.FFSUBSYNC_BIN || "ffsubsync";
const TIMEOUT = 20 * 60_000;
// Tried on 10 videos with their own and with another's subtitles: the right ones moved by the
// expected amount at speed 1, the wrong ones by 19 s or more or at another speed. ffsubsync's
// score told nothing: negative for some right ones, positive for some wrong ones.
const MAX_OFFSET = 15; // seconds

/**
 * An English subtitle file's character encoding, by Python's name for it. Left to guess, ffsubsync
 * takes some older files for encodings Python doesn't have (VISCII), and fails on them.
 */
export function encodingOf(data) {
  if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) return "utf-16";
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return "utf-8-sig";
  return isUtf8(data) ? "utf-8" : "cp1252";
}

/** What ffsubsync did to make the subtitle fit: { offset (seconds), scale (of its speed) }. */
export async function syncSubtitle(video, from, to, { signal } = {}) {
  const encoding = encodingOf(await fs.readFile(from));
  const result = await runFfsubsync([video, "-i", from, "-o", to, "--vad", "webrtc", "--encoding", encoding], { signal });
  // It also ends normally after some errors, with nothing written.
  if (!(await fs.stat(to).catch(() => null))) throw new Error(result.last || "ffsubsync wrote nothing");
  return { offset: result.offset, scale: result.scale };
}

function runFfsubsync(args, { signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn("nice", ["-n", "10", FFSUBSYNC_BIN, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so that the ffmpeg it starts is stopped along with it.
      detached: true
    });
    let log = "";
    const keep = chunk => (log = (log + chunk).slice(-20_000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let stopped = null;
    const stop = why => {
      stopped ??= why;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already over
      }
    };
    const onAbort = () => stop("aborted");
    const timer = setTimeout(() => stop("it took too long"), TIMEOUT);
    signal?.addEventListener("abort", onAbort);
    if (signal?.aborted) onAbort();
    const cleanUp = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", error => {
      cleanUp();
      reject(error);
    });
    child.on("close", code => {
      cleanUp();
      const last = log.trim().split("\n").pop()?.trim().slice(0, 200);
      if (stopped || code !== 0) {
        return reject(new Error(stopped || (code === 127 ? "ffsubsync is not installed" : last || `ffsubsync exited with code ${code}`)));
      }
      const number = pattern => {
        const match = log.match(pattern);
        return match ? Number(match[1]) : null;
      };
      resolve({
        last,
        offset: number(/offset seconds:\s*(-?[\d.]+)/i),
        scale: number(/framerate scale factor:\s*(-?[\d.]+)/i)
      });
    });
  });
}

/** The cues of an .srt: [{ start, end }] in seconds. */
export function srtCues(text) {
  const time = (h, m, s, ms) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, "0")) / 1000;
  return [...text.matchAll(/(\d+):(\d\d):(\d\d)[,.](\d{1,3})[ \t]*-->[ \t]*(\d+):(\d\d):(\d\d)[,.](\d{1,3})/g)]
    .map(m => ({ start: time(...m.slice(1, 5)), end: time(...m.slice(5, 9)) }));
}

/** Reasons to doubt that a subtitle fits its video (none: it looks right). `synced`: syncSubtitle's result. */
export function doubts(cues, seconds, synced = null) {
  const out = [];
  if (seconds && cues.length) {
    const last = Math.max(...cues.map(c => c.end));
    if (last > seconds + 30) out.push("it runs past the end of the video");
    else if (last < seconds * 0.6) out.push("it stops well before the end of the video");
  }
  if (synced) {
    if (synced.offset == null) out.push("the timing correction couldn't be read");
    else if (Math.abs(synced.offset) > MAX_OFFSET) out.push(`its timing had to be moved by ${Math.round(synced.offset)} seconds`);
    // Real for a PAL release, but also how ffsubsync makes another film's subtitles "fit".
    if (synced.scale != null && Math.abs(synced.scale - 1) > 0.005) out.push("its speed had to be changed");
  }
  return out;
}
