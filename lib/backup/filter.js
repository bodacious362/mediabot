// The server filter: a title (a folder with an info.yaml) can say which servers must not copy it in.
//
//   filter:
//     lattepanda: false
//
// The key is a server's label (SERVER_LABEL in .env). A title with `false` under this server's label is
// held back from copies into this server's media library. Copies onto a USB drive are never held back.
import { INFO_FILE, parseInfoYaml } from "../info-yaml.js";

export const LABEL_PATTERN = /^[A-Za-z0-9_]+$/; // a YAML key without quotes, as info.yaml writes it

/** The folder a title's info.yaml is in, relative to a tree's root, or null when it is at the root. */
function titleOf(rel) {
  if (rel !== INFO_FILE && !rel.endsWith(`/${INFO_FILE}`)) return null;
  const dir = rel.slice(0, -INFO_FILE.length - 1);
  return dir || null;
}

/** Whether an info.yaml's text holds the title back from `label`. */
export function holdsBackFrom(text, label) {
  const filter = parseInfoYaml(text).filter;
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return false;
  const want = label.toLowerCase();
  return Object.entries(filter).some(([key, value]) => key.toLowerCase() === want && value === false);
}

/**
 * The titles (folders, relative paths) held back from `label`, found by the info.yaml files in a tree.
 * `read(rel)` gives the text of a file of the tree.
 */
export async function titlesHeldBack(tree, label, read) {
  const held = new Set();
  for (const [rel, entry] of tree) {
    if (entry.kind !== "file") continue;
    const title = titleOf(rel);
    if (!title) continue;
    if (holdsBackFrom(await read(rel), label)) held.add(title);
  }
  return held;
}

/** Whether a path is one of the titles, or inside one. */
function isHeld(rel, held) {
  if (held.has(rel)) return true;
  for (let i = rel.lastIndexOf("/"); i > 0; i = rel.lastIndexOf("/", i - 1)) {
    if (held.has(rel.slice(0, i))) return true;
  }
  return false;
}

/** Only the held titles and everything in them, as a new Map. */
export function onlyTitles(tree, held) {
  const out = new Map();
  if (held.size) for (const [rel, entry] of tree) if (isHeld(rel, held)) out.set(rel, entry);
  return out;
}

/** The tree without the held titles and everything in them. The tree itself is not changed. */
export function withoutTitles(tree, held) {
  if (!held.size) return tree;
  const out = new Map();
  for (const [rel, entry] of tree) if (!isHeld(rel, held)) out.set(rel, entry);
  return out;
}
