// SSH connections, set up the way OpenSSH does it: ~/.ssh/config, known_hosts, the agent and key files.
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import ssh2 from "ssh2";
import { excluder } from "./match.js";

const { BaseAgent, Client, createAgent, utils } = ssh2;

/** Where keys, config and known_hosts are. In Docker that isn't the user's ~/.ssh. */
export const sshDir = () => process.env.BACKUP_SSH_DIR || path.join(os.homedir(), ".ssh");

function expandHome(file) {
  if (/^~[\\/]\.ssh[\\/]/.test(file)) return path.join(sshDir(), file.slice(7));
  return /^~[\\/]/.test(file) ? path.join(os.homedir(), file.slice(2)) : file;
}

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/* ---------- ~/.ssh/config ---------- */

const words = text => [...text.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]);

function wildcard(pattern, text) {
  const regex = pattern.replace(/[\\^$.+()[\]{}|]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${regex}$`, "i").test(text);
}

function matchesHost(patterns, host) {
  if (patterns.some(p => p.startsWith("!") && wildcard(p.slice(1), host))) return false;
  return patterns.some(p => !p.startsWith("!") && wildcard(p, host));
}

function includedFiles(pattern) {
  const full = path.resolve(sshDir(), expandHome(pattern));
  if (!/[*?[]/.test(path.basename(full))) return [full];
  try {
    const matches = excluder([path.basename(full)]);
    return readdirSync(path.dirname(full)).filter(name => matches(name, false)).sort().map(name => path.join(path.dirname(full), name));
  } catch {
    return [];
  }
}

/** The settings of ~/.ssh/config for a host: lower-case names, the first value of each; `identityfile` has all. */
export function sshConfigFor(host, file = path.join(sshDir(), "config")) {
  const found = { identityfile: [] };
  const read = (name, applies, depth) => {
    for (const line of readText(name).split(/\r?\n/)) {
      const match = /^\s*([A-Za-z]+)\s*(?:=|\s)\s*(.+?)\s*$/.exec(line);
      if (!match) continue;
      const key = match[1].toLowerCase();
      const values = words(match[2]);
      if (key === "host") applies = matchesHost(values, host);
      else if (key === "match") applies = values.length === 1 && values[0].toLowerCase() === "all";
      else if (!applies) continue;
      else if (key === "include" && depth < 8) for (const v of values) for (const f of includedFiles(v)) read(f, true, depth + 1);
      else if (key === "identityfile") found.identityfile.push(values[0]);
      else found[key] ??= values.join(" ");
    }
  };
  read(file, true, 0);
  return found;
}

/** A location's host, user and port after ~/.ssh/config. */
export function resolveTarget({ host, user, port }) {
  const config = sshConfigFor(host);
  const target = {
    alias: host,
    host: config.hostname ? config.hostname.replaceAll("%h", host) : host,
    port: port || Number(config.port) || 22,
    user: user || config.user || "",
    config
  };
  if (!target.user) {
    try {
      target.user = os.userInfo().username;
    } catch {
      throw new Error(`no user for ${host}: write it as user@${host}:/path`);
    }
  }
  return target;
}

/* ---------- known_hosts ---------- */

function hostListed(list, name) {
  if (list.startsWith("|1|")) {
    const [, , salt, hash] = list.split("|");
    return crypto.createHmac("sha1", Buffer.from(salt, "base64")).update(name).digest("base64") === hash;
  }
  return matchesHost(list.split(","), name);
}

/** The keys recorded for a host: [{ type, key, revoked }]. */
export function knownKeys(text, host, port) {
  const name = (port === 22 ? host : `[${host}]:${port}`).toLowerCase();
  const keys = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const parts = line.trim().split(/\s+/);
    const marker = parts[0].startsWith("@") ? parts.shift() : "";
    if (marker === "@cert-authority" || parts.length < 3 || !hostListed(parts[0], name)) continue;
    keys.push({ type: parts[1], key: Buffer.from(parts[2], "base64"), revoked: marker === "@revoked" });
  }
  return keys;
}

const HOST_KEY_ALGORITHMS = {
  "ssh-ed25519": ["ssh-ed25519"],
  "ecdsa-sha2-nistp256": ["ecdsa-sha2-nistp256"],
  "ecdsa-sha2-nistp384": ["ecdsa-sha2-nistp384"],
  "ecdsa-sha2-nistp521": ["ecdsa-sha2-nistp521"],
  "ssh-rsa": ["rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"]
};

/*
 * Host keys seen on a connection but not yet trusted, by "host:port". The Backup tab offers to trust them
 * (trustHostKey); nothing is written to known_hosts before the user says so.
 */
const pendingHostKeys = new Map();
// The file that trusted keys are added to: the app's own, in the data folder (it is writable; ~/.ssh may not be).
let trustedHostsFile = null;

export function setTrustedHostsFile(file) {
  trustedHostsFile = file;
}

const hostKeyFingerprint = key => `SHA256:${crypto.createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
const keyTypeOf = key => key.subarray(4, 4 + key.readUInt32BE(0)).toString();

/** The host keys waiting for the user's answer, without the key data. */
export function pendingHostKeyList() {
  return [...pendingHostKeys.entries()].map(([id, entry]) => ({
    id, alias: entry.alias, host: entry.host, port: entry.port, type: entry.type, fingerprint: entry.fingerprint
  }));
}

/** Adds a pending host key to the trusted file, if the fingerprint shown to the user is the same one. */
export function trustHostKey(id, fingerprint) {
  const entry = pendingHostKeys.get(id);
  if (!entry) throw Object.assign(new Error("That host key is no longer waiting: run the backup again"), { status: 404 });
  if (entry.fingerprint !== fingerprint) throw Object.assign(new Error("The fingerprint does not match: run the backup again"), { status: 409 });
  if (!trustedHostsFile) throw new Error("No file to add the host key to");
  const name = entry.port === 22 ? entry.host : `[${entry.host}]:${entry.port}`;
  const line = `${name} ${entry.type} ${entry.key.toString("base64")}\n`;
  let text = "";
  try {
    text = readFileSync(trustedHostsFile, "utf8");
  } catch {
    // no file yet
  }
  appendFileSync(trustedHostsFile, `${text && !text.endsWith("\n") ? "\n" : ""}${line}`);
  pendingHostKeys.delete(id);
  return entry;
}

function hostKeyCheck(target, ssh) {
  const files = [
    ...(ssh.knownHosts
      ? [expandHome(ssh.knownHosts)]
      : [...words(target.config.userknownhostsfile || "").map(expandHome), path.join(sshDir(), "known_hosts")]),
    ...(trustedHostsFile ? [trustedHostsFile] : [])
  ];
  const keys = knownKeys(files.map(readText).join("\n"), target.host, target.port);
  const valid = keys.filter(k => !k.revoked);
  // Ask only for the types on record: the server may prefer one that isn't, which would fail the check.
  const algorithms = [...new Set(valid.flatMap(k => HOST_KEY_ALGORITHMS[k.type] || []))];
  const id = `${target.host}:${target.port}`;
  return {
    algorithms,
    problem(key) {
      if (keys.some(k => k.revoked && k.key.equals(key))) return `the host key of ${target.alias} is revoked in known_hosts`;
      if (valid.some(k => k.key.equals(key))) {
        pendingHostKeys.delete(id);
        return null;
      }
      if (valid.length) {
        return `HOST KEY MISMATCH for ${target.alias}: the server's key differs from the one in known_hosts (possible man-in-the-middle)`;
      }
      const fingerprint = hostKeyFingerprint(key);
      pendingHostKeys.set(id, {
        alias: target.alias, host: target.host, port: target.port, type: keyTypeOf(key), key: Buffer.from(key), fingerprint
      });
      const scan = `ssh-keyscan ${target.port === 22 ? "" : `-p ${target.port} `}${target.host}`;
      return `${target.alias} is not in known_hosts (${files.join(", ")}). Its key has the fingerprint ${fingerprint}. ` +
        `If that is right, add the output of "${scan}" to the file`;
    }
  };
}

/* ---------- Keys ---------- */

const parseKey = (data, passphrase) => {
  const key = utils.parseKey(data, passphrase);
  if (key instanceof Error) throw key;
  return Array.isArray(key) ? key[0] : key;
};
const publicOf = key => parseKey(key).getPublicSSH();

/** Offers only some of an agent's keys. */
class AgentKeys extends BaseAgent {
  constructor(agent, keys) {
    super();
    this.agent = agent;
    this.keys = keys;
  }
  getIdentities(callback) {
    callback(null, this.keys);
  }
  sign(...args) {
    this.agent.sign(...args);
  }
}

async function openAgent(ssh) {
  const socket = process.platform === "win32" ? "\\\\.\\pipe\\openssh-ssh-agent" : process.env.SSH_AUTH_SOCK;
  if (!ssh.useAgent || !socket) return { agent: null, keys: [] };
  const agent = createAgent(socket);
  const keys = await new Promise(resolve => agent.getIdentities((error, list) => resolve(error ? [] : list)));
  return { agent, keys };
}

function loadKey(file) {
  const data = readFileSync(file);
  const passphrase = process.env.SUPERCOPY_SSH_PASSPHRASE;
  try {
    return parseKey(data, passphrase || undefined);
  } catch (error) {
    if (/passphrase/i.test(error.message) && !passphrase) {
      throw new Error("the key has a passphrase: load it into ssh-agent or set SUPERCOPY_SSH_PASSPHRASE");
    }
    throw error;
  }
}

/** Make a key pair: `file` and `file`.pub. Fails if there already is one. */
export async function createKey(file, comment) {
  const pair = utils.generateKeyPairSync("ed25519", { comment });
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fsp.writeFile(file, pair.private, { mode: 0o600, flag: "wx" });
  await fsp.writeFile(`${file}.pub`, `${pair.public.trim()}\n`);
}

/**
 * What to log in with, in OpenSSH's order. It matters: servers hang up after a few rejected keys.
 *  0. The backup's own key (ssh.ownKey), made by createKey(). The others still count: it may not be allowed on the host yet.
 *  1. The keys named in our config, then in ~/.ssh/config; signed by the agent if it has them (by their .pub file).
 *  2. Unless "IdentitiesOnly yes": the agent's other keys, and the default key files if none was named.
 *  3. SUPERCOPY_SSH_PASSWORD.
 */
async function authMethods(target, ssh) {
  const { agent, keys: agentKeys } = await openAgent(ssh);
  const username = target.user;
  const methods = [];
  const problems = [];
  const offered = new Set();
  const offer = (key, method) => {
    const id = publicOf(key).toString("base64");
    if (offered.has(id)) return;
    offered.add(id);
    methods.push({ username, ...method });
  };
  const offerAgentKey = key => offer(key, { type: "agent", agent: new AgentKeys(agent, [key]) });

  if (ssh.ownKey) {
    try {
      const key = loadKey(ssh.ownKey);
      offer(key, { type: "publickey", key });
    } catch (error) {
      if (error.code !== "ENOENT") problems.push(`${ssh.ownKey}: ${error.message}`);
    }
  }

  const named = [...new Set([...ssh.identityFiles, ...target.config.identityfile].map(f => path.resolve(expandHome(f))))];
  for (const file of named) {
    try {
      const pub = readText(`${file}.pub`);
      const held = pub && agentKeys.find(key => publicOf(key).equals(publicOf(pub)));
      if (held) offerAgentKey(held);
      else {
        const key = loadKey(file);
        offer(key, { type: "publickey", key });
      }
    } catch (error) {
      problems.push(error.code === "ENOENT" ? `${file} does not exist` : `${file}: ${error.message}`);
    }
  }

  if (target.config.identitiesonly?.toLowerCase() !== "yes") {
    agentKeys.forEach(offerAgentKey);
    if (!named.length) {
      for (const name of ["id_ed25519", "id_ecdsa", "id_rsa"]) {
        try {
          const key = loadKey(path.join(sshDir(), name));
          offer(key, { type: "publickey", key });
        } catch {
          // not there, or not usable without a passphrase
        }
      }
    }
  }
  const password = process.env.SUPERCOPY_SSH_PASSWORD;
  if (password) methods.push({ username, type: "password", password });

  if (!methods.length) {
    throw new Error(problems.length
      ? `no usable SSH keys: ${problems.join("; ")}`
      : `no SSH key found: put one in ${sshDir()}, name it under ssh: identity_files, or use an ssh-agent. "Create SSH key" makes one for this backup`);
  }
  return methods;
}

/** Log in to a host. Resolves to a connected ssh2 Client. */
export async function connect(location, ssh, signal) {
  const target = resolveTarget(location);
  const where = `${target.user}@${target.host}:${target.port}`;
  const check = ssh.insecureIgnoreHostKey ? null : hostKeyCheck(target, ssh);
  const authHandler = await authMethods(target, ssh);
  signal?.throwIfAborted();

  return new Promise((resolve, reject) => {
    const client = new Client();
    let hostProblem = null;
    const abort = () => fail(signal.reason);
    const fail = error => {
      signal?.removeEventListener("abort", abort);
      client.destroy();
      if (error === signal?.reason) return reject(error);
      const message = hostProblem
        || (error.level === "client-authentication" ? `${where} rejected the login (tried ${authHandler.length} key${authHandler.length === 1 ? "" : "s"})` : error.message);
      reject(new Error(`connect ${where}: ${message}`));
    };
    signal?.addEventListener("abort", abort, { once: true });
    client.on("error", fail);
    const closed = () => fail(new Error("the server closed the connection"));
    client.on("close", closed);
    client.on("ready", () => {
      signal?.removeEventListener("abort", abort);
      client.removeListener("close", closed);
      client.removeListener("error", fail);
      client.on("error", () => {}); // "close" follows, and is what counts
      resolve(client);
    });
    client.connect({
      host: target.host,
      port: target.port,
      username: target.user,
      authHandler,
      readyTimeout: ssh.connectTimeout,
      // Notices a server that stopped answering, so that a copy fails and is retried instead of hanging.
      keepaliveInterval: 20_000,
      keepaliveCountMax: 2,
      algorithms: check?.algorithms.length ? { serverHostKey: check.algorithms } : undefined,
      hostVerifier: key => {
        hostProblem = check?.problem(key) ?? null;
        return !hostProblem;
      }
    });
  });
}
