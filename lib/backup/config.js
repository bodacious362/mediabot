// Backup configs: YAML files with the structure of supercopy's, except that both
// `source` and `destination` can be a local path or a remote "[user@]host:/path".
//
//   defaults: { workers, delete_from_destination, delete_first, dry_run, exclude }
//   ssh:      { identity_files, use_agent, known_hosts, insecure_ignore_host_key, connect_timeout }
//   jobs:     [{ name, source, destination, user, port, ...the same keys as defaults }]
import path from "node:path";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { excluder } from "./match.js";

const JOB_OPTIONS = {
  workers: "number",
  delete_from_destination: "boolean",
  delete_first: "boolean", // not in supercopy: make room by deleting before copying
  dry_run: "boolean",
  exclude: "strings"
};
const KEYS = {
  defaults: JOB_OPTIONS,
  ssh: {
    identity_files: "strings",
    use_agent: "boolean",
    known_hosts: "string",
    insecure_ignore_host_key: "boolean",
    connect_timeout: "duration"
  },
  job: { name: "string", source: "string", destination: "string", user: "string", port: "number", ...JOB_OPTIONS }
};
const MAX_WORKERS = 64;
const DURATION = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

function parseDuration(value) {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(value));
  return match ? Number(match[1]) * DURATION[match[2]] : null;
}

const TYPES = {
  string: { is: v => typeof v === "string", label: "text" },
  number: { is: Number.isInteger, label: "a whole number" },
  boolean: { is: v => typeof v === "boolean", label: "true or false" },
  strings: { is: v => Array.isArray(v) && v.every(item => typeof item === "string"), label: "a list of texts" },
  duration: { is: v => parseDuration(v) > 0, label: 'a duration such as "15s"' }
};

/** Check a section's keys and types; drops empty (null) values. */
function checkSection(value, keys, where) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${where}: expected "key: value" lines`);
  const out = {};
  for (const [name, v] of Object.entries(value)) {
    const type = TYPES[Object.hasOwn(keys, name) ? keys[name] : ""];
    if (!type) throw new Error(`${where}: unknown key "${name}"`);
    if (v == null) continue;
    if (!type.is(v)) throw new Error(`${where}: ${name} must be ${type.label}`);
    out[name] = v;
  }
  return out;
}

/**
 * "/path" (or "D:/path" on Windows) → { kind: "local", path }.
 * "[user@]host:/path" → { kind: "ssh", user, host, path }; an IPv6 host goes in brackets.
 */
export function parseLocation(text, platform = process.platform) {
  const windows = platform === "win32";
  const local = windows ? path.win32 : path.posix;
  if (/^[A-Za-z]:([\\/]|$)/.test(text)) {
    if (!windows) throw new Error(`"${text}" is a Windows path, but this server doesn't run on Windows`);
    return { kind: "local", path: local.resolve(`${text}/`) };
  }
  if (text.startsWith("/")) return { kind: "local", path: local.resolve(text) };

  const match = /^(?:([^@:]*)@)?(?:\[([^\]]+)\]|([^:@[\]/\\]+)):(.*)$/s.exec(text);
  if (!match) throw new Error(`"${text}" is neither a full local path nor [user@]host:/path`);
  const [, user, ipv6, name, remote] = match;
  if (user === "") throw new Error(`"${text}": empty user`);
  if (!remote) throw new Error(`"${text}": empty remote path`);
  // SFTP resolves relative paths from the login folder.
  const dir = remote === "~" ? "." : remote.replace(/^~\/+/, "") || ".";
  const clean = path.posix.normalize(dir);
  return { kind: "ssh", user: user || "", host: ipv6 || name, port: 0, path: clean.length > 1 ? clean.replace(/\/$/, "") : clean };
}

/** Whether `child` is `parent` or in it, for two locations of parseLocation(). */
export function isWithin(child, parent) {
  if (child.kind !== parent.kind) return false;
  let from = parent.path;
  let to = child.path;
  let api = path;
  if (child.kind === "ssh") {
    if (child.host !== parent.host || child.port !== parent.port) return false;
    api = path.posix;
  } else if (process.platform === "win32" || process.platform === "darwin") {
    from = from.toLowerCase();
    to = to.toLowerCase();
  }
  const rel = api.relative(from, to);
  return rel === "" || (rel !== ".." && !/^\.\.[\\/]/.test(rel) && !api.isAbsolute(rel));
}

export const overlaps = (a, b) => isWithin(a, b) || isWithin(b, a);

function resolveJob(spec, defaults) {
  if (!spec.source) throw new Error("source is required");
  if (!spec.destination) throw new Error("destination is required");
  const source = parseLocation(spec.source);
  const destination = parseLocation(spec.destination);

  if (spec.port != null && (spec.port < 1 || spec.port > 65535)) throw new Error(`invalid port ${spec.port}`);
  const remotes = [source, destination].filter(side => side.kind === "ssh");
  if ((spec.user || spec.port) && remotes.length !== 1) {
    throw new Error("user and port need exactly one remote side; otherwise use user@host and ~/.ssh/config");
  }
  if (spec.user) remotes[0].user = spec.user;
  if (spec.port) remotes[0].port = spec.port;
  if (overlaps(source, destination)) throw new Error("source and destination overlap");

  // Several files at once only helps over a network; a USB drive gets slower from it.
  const workers = spec.workers ?? defaults.workers ?? (remotes.length ? 4 : 1);
  if (workers < 1 || workers > MAX_WORKERS) throw new Error(`workers must be between 1 and ${MAX_WORKERS}, got ${workers}`);
  const exclude = [...(defaults.exclude || []), ...(spec.exclude || [])];
  excluder(exclude); // throws on a bad pattern

  const pick = name => spec[name] ?? defaults[name] ?? false;
  const nameless = path.basename(source.path);
  return {
    name: spec.name || (nameless && nameless !== "." ? nameless : source.host || "root"),
    sourceText: spec.source,
    destinationText: spec.destination,
    source,
    destination,
    workers,
    exclude,
    del: pick("delete_from_destination"),
    deleteFirst: pick("delete_first"),
    dryRun: pick("dry_run")
  };
}

/** Parse and check a config. Returns { spec: as written, ssh, jobs: resolved }; throws saying what is wrong. */
export function parseConfig(text) {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(doc.errors[0].message);
  const spec = doc.toJS({ maxAliasCount: 100 }) ?? {};
  if (typeof spec !== "object" || Array.isArray(spec)) throw new Error("expected defaults:, ssh: and jobs:");
  for (const name of Object.keys(spec)) {
    if (!["defaults", "ssh", "jobs"].includes(name)) throw new Error(`unknown key "${name}"`);
  }
  const defaults = checkSection(spec.defaults, KEYS.defaults, "defaults");
  const ssh = checkSection(spec.ssh, KEYS.ssh, "ssh");
  if (!Array.isArray(spec.jobs) || !spec.jobs.length) throw new Error("config has no jobs");

  const errors = [];
  const jobs = [];
  spec.jobs.forEach((raw, i) => {
    const label = `job ${raw?.name || `#${i + 1}`}`;
    try {
      jobs.push(resolveJob(checkSection(raw, KEYS.job, label), defaults));
    } catch (error) {
      errors.push(error.message.startsWith(label) ? error.message : `${label}: ${error.message}`);
    }
  });
  jobs.forEach((a, i) => {
    for (const b of jobs.slice(i + 1)) {
      if (a.name === b.name) errors.push(`duplicate job name "${a.name}" (give each a name of its own)`);
      if ((a.del || b.del) && overlaps(a.destination, b.destination)) {
        errors.push(`jobs "${a.name}" and "${b.name}" have overlapping destinations and one deletes from its destination; that would delete the other job's files`);
      }
    }
  });
  if (errors.length) throw new Error(errors.join("\n"));

  return {
    spec,
    jobs,
    ssh: {
      identityFiles: ssh.identity_files || [],
      useAgent: ssh.use_agent ?? true,
      knownHosts: ssh.known_hosts || "",
      insecureIgnoreHostKey: ssh.insecure_ignore_host_key || false,
      connectTimeout: parseDuration(ssh.connect_timeout ?? "15s")
    }
  };
}

/** The text of a config with other values: only what differs is changed, so comments stay. */
export function updateConfigText(text, spec) {
  const doc = parseDocument(text || "");
  if (doc.errors.length || !isMap(doc.contents)) return newConfigText(spec);
  const merge = (at, before, after) => {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    const node = doc.getIn(at, true);
    if (isMap(node) && after && typeof after === "object" && !Array.isArray(after)) {
      for (const name of new Set([...Object.keys(before || {}), ...Object.keys(after)])) {
        if (after[name] === undefined) doc.deleteIn([...at, name]);
        else merge([...at, name], before?.[name], after[name]);
      }
    } else if (isSeq(node) && Array.isArray(after) && after.length === before?.length) {
      after.forEach((item, i) => merge([...at, i], before[i], item));
    } else if (isScalar(node) && (after === null || typeof after !== "object")) {
      node.value = after;
    } else {
      doc.setIn(at, doc.createNode(after));
    }
  };
  const before = doc.toJS();
  for (const name of ["defaults", "ssh", "jobs"]) {
    if (spec[name] === undefined) doc.deleteIn([name]);
    else merge([name], before[name], spec[name]);
  }
  return doc.toString({ lineWidth: 0 });
}

function newConfigText(spec) {
  const doc = parseDocument("{}");
  doc.contents = doc.createNode(spec);
  return doc.toString({ lineWidth: 0 });
}
