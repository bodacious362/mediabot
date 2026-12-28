// Compares a source with a destination and decides what to copy, skip and delete. No I/O.
// Files are the same when their relative path and size are; times don't count.
//
// A tree is a Map of relative path ("Show/Season 1/a.mkv") to { kind: "file" | "dir" | "other", size, mtime }.
// "other" is a symlink or special file: never copied, never deleted.

const KIND_NAMES = { file: "a file", dir: "a folder", other: "a link or special file" };

function* parents(rel) {
  for (let i = rel.lastIndexOf("/"); i > 0; i = rel.lastIndexOf("/", i - 1)) yield rel.slice(0, i);
}

/**
 * @param {object} [options]
 * @param {boolean} [options.del]  delete what is not on the source
 * @param {boolean} [options.caseInsensitive]  the destination doesn't tell "A" from "a"
 * @param {(name: string) => string} [options.mapName]  a source name → the name it gets on the destination
 * @param {(rel: string) => string|null} [options.nameProblem]  why a destination path can't be created
 */
export function buildPlan(src, dst, { del = false, caseInsensitive = false, mapName, nameProblem } = {}) {
  const plan = {
    mkdirs: [], // parents before children
    copies: [], // sorted by path
    deletes: [], // files first, then folders, deepest first
    conflicts: [], // { rel, dest, reason }: reported and left alone
    skipped: 0,
    skippedBytes: 0,
    copyBytes: 0,
    deleteBytes: 0,
    deleteFiles: 0,
    links: 0,
    // What the destination has once this is done.
    filesAfter: 0,
    bytesAfter: 0
  };
  const key = caseInsensitive ? rel => rel.toLowerCase() : rel => rel;
  const destRel = mapName ? rel => rel.split("/").map(mapName).join("/") : rel => rel;

  const dstByKey = new Map();
  for (const [rel, entry] of dst) {
    dstByKey.set(key(rel), entry);
    if (entry.kind === "file") {
      plan.filesAfter += 1;
      plan.bytesAfter += entry.size;
    }
  }

  const items = [...src.keys()].sort().map(rel => ({ rel, dest: destRel(rel), entry: src.get(rel) }));
  const srcByKey = new Map();
  const clashing = new Set();
  for (const item of items) {
    const k = key(item.dest);
    const first = srcByKey.get(k);
    if (first) clashing.add(first).add(item);
    else srcByKey.set(k, item);
  }

  // Nothing below these is touched.
  const blocked = new Set();
  const isBlocked = rel => {
    if (!blocked.size) return false;
    for (const parent of parents(key(rel))) if (blocked.has(parent)) return true;
    return false;
  };
  const conflict = ({ rel, dest }, reason) => {
    plan.conflicts.push({ rel, dest, reason });
    blocked.add(key(dest));
  };

  for (const item of items) {
    const { rel, dest, entry } = item;
    if (entry.kind === "other") {
      plan.links += 1;
      blocked.add(key(dest)); // may be a linked folder: what the destination has there isn't "extra"
      continue;
    }
    if (isBlocked(dest)) continue;
    if (clashing.has(item)) {
      conflict(item, "another source path would get the same name");
      continue;
    }
    const problem = nameProblem?.(dest);
    if (problem) {
      conflict(item, problem);
      continue;
    }
    const existing = dstByKey.get(key(dest));
    if (existing && existing.kind !== entry.kind) {
      conflict(item, `${KIND_NAMES[entry.kind]} on the source, ${KIND_NAMES[existing.kind]} at the destination`);
    } else if (entry.kind === "dir") {
      if (!existing) plan.mkdirs.push({ rel, dest, mtime: entry.mtime });
    } else if (existing?.size === entry.size) {
      plan.skipped += 1;
      plan.skippedBytes += entry.size;
    } else {
      plan.copies.push({ rel, dest, size: entry.size, mtime: entry.mtime, oldSize: existing?.size });
      plan.copyBytes += entry.size;
      plan.filesAfter += existing ? 0 : 1;
      plan.bytesAfter += entry.size - (existing?.size ?? 0);
    }
  }

  if (del) {
    const files = [];
    const dirs = [];
    for (const [rel, entry] of dst) {
      if (entry.kind === "other" || srcByKey.has(key(rel)) || isBlocked(rel)) continue;
      (entry.kind === "dir" ? dirs : files).push({ dest: rel, size: entry.size || 0, isDir: entry.kind === "dir" });
    }
    const depth = item => item.dest.split("/").length;
    const byPath = (a, b) => (a.dest < b.dest ? -1 : 1);
    files.sort(byPath);
    dirs.sort((a, b) => depth(b) - depth(a) || byPath(a, b));
    plan.deletes = [...files, ...dirs];
    plan.deleteFiles = files.length;
    plan.deleteBytes = files.reduce((sum, f) => sum + f.size, 0);
  }
  return plan;
}

/**
 * What a plan changes, per folder at the top of the job (a movie, a show); "" has the files that are in none.
 * `folder` is the name on the destination, which is what runJobs() takes to sync only that one.
 */
export function groupDifferences(plan, { caseInsensitive = false } = {}) {
  const groups = new Map();
  const groupOf = (dest, isDir) => {
    const slash = dest.indexOf("/");
    const folder = slash > 0 ? dest.slice(0, slash) : isDir ? dest : "";
    const key = caseInsensitive ? folder.toLowerCase() : folder;
    if (!groups.has(key)) groups.set(key, { folder, copies: 0, copyBytes: 0, deletes: 0, deleteBytes: 0, conflicts: 0, files: [] });
    return groups.get(key);
  };
  const add = (group, type, dest, rest) => {
    group.files.push({ type, path: group.folder ? dest.slice(group.folder.length + 1) : dest, ...rest });
  };
  // Folders only matter when nothing in them does: an empty one that is made or deleted.
  for (const { dest } of plan.mkdirs) groupOf(dest, true);
  for (const { dest, size, oldSize } of plan.copies) {
    const group = groupOf(dest);
    group.copies += 1;
    group.copyBytes += size;
    add(group, oldSize === undefined ? "new" : "changed", dest, { size, oldSize });
  }
  for (const { dest, size, isDir } of plan.deletes) {
    const group = groupOf(dest, isDir);
    if (isDir) continue;
    group.deletes += 1;
    group.deleteBytes += size;
    add(group, "delete", dest, { size });
  }
  for (const { dest, reason } of plan.conflicts) {
    const group = groupOf(dest);
    group.conflicts += 1;
    add(group, "conflict", dest, { reason });
  }
  const list = [...groups.values()].sort((a, b) => a.folder.localeCompare(b.folder, undefined, { numeric: true }));
  for (const group of list) group.files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  return list;
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Why Windows can't store a path, or null. */
export function windowsNameProblem(rel) {
  for (const name of rel.split("/")) {
    if (/[<>:"\\|?*]/.test(name)) return `"${name}" has a character that is not allowed on Windows`;
    if (/[\x00-\x1f]/.test(name)) return `"${name}" has a control character`;
    if (/[. ]$/.test(name)) return `"${name}" ends with a dot or space, which is not allowed on Windows`;
    if (RESERVED.test(name.replace(/\.[^.]*$/, ""))) return `"${name}" is reserved on Windows`;
  }
  return null;
}
