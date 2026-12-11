// exFAT/FAT drives can't store some characters that are fine on Linux, such as
// "?" or ":". Names going onto such a drive get full-width look-alikes instead,
// and are turned back when restored.
const ILLEGAL = '?:*"<>|\\';
const SAFE = "？：＊＂＜＞｜＼";

const FAT_TYPES = new Set(["exfat", "vfat", "msdos"]);

export const isFatType = fstype => FAT_TYPES.has(fstype);

export function encodeFatName(name) {
  return name
    .replace(/[?:*"<>|\\]/g, c => SAFE[ILLEGAL.indexOf(c)])
    .replace(/[\x01-\x1f]/g, c => String.fromCharCode(0x2400 + c.charCodeAt(0)))
    .replace(/\.$/, "．"); // the driver silently drops a trailing dot
}

export function decodeFatName(name) {
  const out = name
    .replace(/[？：＊＂＜＞｜＼]/g, c => ILLEGAL[SAFE.indexOf(c)])
    .replace(/[␁-␟]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x2400))
    .replace(/．$/, ".");
  return out === "." || out === ".." ? name : out;
}
