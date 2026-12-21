// The remote side of a copy: a folder on an SSH server, over SFTP. Nothing but SSH is needed there.
import path from "node:path";
import { TEMP_DIR } from "./local.js";
import { connect } from "./ssh.js";
import { walkTree } from "./walk.js";

const NO_SUCH_FILE = 2;
const CHUNK = 32 * 1024; // what every SFTP server accepts
const IN_FLIGHT = 64; // requests per file, so that a long round trip doesn't slow a copy down

/** One connection to a host, shared by a run's jobs. Connects when needed, and again after it dropped. */
export class SshHost {
  #connecting = null;
  #waiting = new Set(); // rejects the calls without an answer yet
  #closed = false;

  constructor(location, ssh, signal) {
    this.location = location;
    this.ssh = ssh;
    this.signal = signal;
  }

  #session() {
    if (this.#closed) return Promise.reject(new Error("connection closed"));
    this.#connecting ??= this.#open().catch(error => {
      this.#connecting = null;
      throw error;
    });
    return this.#connecting;
  }

  async #open() {
    const client = await connect(this.location, this.ssh, this.signal);
    const lost = () => {
      if (this.client !== client) return;
      this.client = null;
      this.#connecting = null;
      for (const reject of [...this.#waiting]) reject(new Error("connection lost"));
    };
    this.client = client;
    client.on("close", lost);
    return new Promise((resolve, reject) => {
      const failed = error => {
        client.destroy();
        reject(new Error(`start SFTP on ${this.location.host}: ${error.message}`));
      };
      this.#waiting.add(failed);
      client.sftp((error, sftp) => {
        this.#waiting.delete(failed);
        if (error) return failed(error);
        sftp.on("error", () => client.destroy());
        sftp.on("close", () => client.destroy());
        resolve(sftp);
      });
    });
  }

  /** Call an ssh2 SFTP method; rejects when the connection drops instead of waiting for ever. */
  async call(method, ...args) {
    const sftp = await this.#session();
    return new Promise((resolve, reject) => {
      const settle = done => value => {
        this.#waiting.delete(lost);
        done(value);
      };
      const lost = settle(reject);
      this.#waiting.add(lost);
      try {
        sftp[method](...args, (error, result) => (error ? lost(error) : settle(resolve)(result)));
      } catch (error) {
        lost(error);
      }
    });
  }

  /** After a failed copy: drop the connection if it no longer answers, so that the next call makes a new one. */
  async recover() {
    const { client } = this;
    if (!client) return;
    const timer = setTimeout(() => client.destroy(), 10_000);
    await this.call("realpath", ".").catch(() => client.destroy());
    clearTimeout(timer);
  }

  close() {
    this.#closed = true;
    const { client } = this;
    for (const reject of [...this.#waiting]) reject(new Error("connection closed"));
    client?.end();
    if (client) setTimeout(() => client.destroy(), 2000).unref();
  }
}

const kindOf = attrs => (attrs.isFile() ? "file" : attrs.isDirectory() ? "dir" : "other");

export class RemoteFolder {
  fat = false;
  caseInsensitive = false;
  windowsNames = false;

  constructor(host, root) {
    this.host = host;
    this.root = root;
    this.temp = path.posix.join(root, TEMP_DIR);
    this.parts = 0;
  }

  full(rel) {
    return rel ? path.posix.join(this.root, rel) : this.root;
  }

  async walk({ optional = false, ...options } = {}) {
    const readDir = async rel => (await this.host.call("readdir", this.full(rel))).map(({ filename, attrs }) => ({
      name: filename, kind: kindOf(attrs), size: attrs.size, mtime: attrs.mtime
    }));
    try {
      return await walkTree(readDir, options);
    } catch (error) {
      if (error.code !== NO_SUCH_FILE) throw error;
      if (optional) return { tree: new Map(), errors: [] };
      throw new Error(`${this.root} does not exist`);
    }
  }

  async open(rel) {
    const handle = await this.host.call("open", this.full(rel), "r");
    const close = () => this.host.call("close", handle).catch(() => {});
    try {
      const stat = await this.host.call("fstat", handle);
      if (!stat.isFile()) throw new Error("no longer a regular file");
      return { size: stat.size, chunks: this.#read(handle, stat.size), close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  /** A file's content in order, asking for many parts of it at once. */
  async *#read(handle, size) {
    const readPart = async position => {
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK, size - position));
      for (let filled = 0; filled < buffer.length;) {
        const got = await this.host.call("read", handle, buffer, filled, buffer.length - filled, position + filled);
        if (!got) throw new Error(`the file got shorter than ${size} bytes while it was copied`);
        filled += got;
      }
      return buffer;
    };
    const parts = [];
    for (let position = 0; position < size || parts.length;) {
      while (parts.length < IN_FLIGHT && position < size) {
        const part = readPart(position);
        part.catch(() => {}); // reported when its turn comes, if it does
        parts.push(part);
        position += CHUNK;
      }
      yield await parts.shift();
    }
  }

  async #mkdirAll(dir) {
    const stat = await this.host.call("stat", dir).catch(error => {
      if (error.code === NO_SUCH_FILE) return null;
      throw error;
    });
    if (stat?.isDirectory()) return;
    if (stat) throw new Error(`${dir} is not a folder`);
    const parent = path.posix.dirname(dir);
    if (parent !== dir) await this.#mkdirAll(parent);
    try {
      await this.host.call("mkdir", dir);
    } catch (error) {
      // Another file's copy may just have made it.
      if (!(await this.host.call("stat", dir).then(s => s.isDirectory(), () => false))) throw error;
    }
  }

  async prepare() {
    await this.#mkdirAll(this.root);
    await this.cleanup(); // left by an interrupted run
    await this.#mkdirAll(this.temp);
  }

  async cleanup() {
    const left = await this.host.call("readdir", this.temp).catch(error => {
      if (error.code === NO_SUCH_FILE) return null;
      throw error;
    });
    if (!left) return;
    for (const { filename } of left) await this.host.call("unlink", path.posix.join(this.temp, filename));
    await this.host.call("rmdir", this.temp);
  }

  async mkdir(rel) {
    await this.#mkdirAll(this.full(rel));
  }

  async put(rel, chunks, { mtime } = {}) {
    const temp = path.posix.join(this.temp, `part-${++this.parts}`);
    const handle = await this.host.call("open", temp, "w");
    try {
      try {
        await this.#write(handle, chunks);
        await this.host.call("ext_openssh_fsync", handle).catch(() => {}); // not every server can
      } catch (error) {
        await this.host.call("close", handle).catch(() => {});
        throw error;
      }
      await this.host.call("close", handle);
      if (mtime) await this.host.call("utimes", temp, mtime, mtime).catch(() => {});
      const target = this.full(rel);
      await this.#mkdirAll(path.posix.dirname(target));
      await this.#rename(temp, target);
    } catch (error) {
      await this.host.call("unlink", temp).catch(() => {});
      throw error;
    }
  }

  async #write(handle, chunks) {
    const pending = new Set();
    let position = 0;
    let failure = null;
    try {
      for await (const chunk of chunks) {
        for (let at = 0; at < chunk.length; at += CHUNK) {
          if (failure) throw failure;
          const length = Math.min(CHUNK, chunk.length - at);
          const write = this.host.call("write", handle, chunk, at, length, position)
            .catch(error => { failure ??= error; })
            .finally(() => pending.delete(write));
          pending.add(write);
          position += length;
          if (pending.size >= IN_FLIGHT) await Promise.race(pending);
        }
      }
    } finally {
      await Promise.all(pending);
    }
    if (failure) throw failure;
  }

  async #rename(from, to) {
    try {
      // Plain SFTP renames don't replace an existing file.
      await this.host.call("ext_openssh_rename", from, to);
    } catch (error) {
      if (!/does not support|unsupported/i.test(error.message) && error.code !== 8) throw error;
      await this.host.call("unlink", to).catch(e => {
        if (e.code !== NO_SUCH_FILE) throw e;
      });
      await this.host.call("rename", from, to);
    }
  }

  async setTime(rel, mtime) {
    if (mtime) await this.host.call("utimes", this.full(rel), mtime, mtime);
  }

  async remove(rel, isDir) {
    try {
      await this.host.call(isDir ? "rmdir" : "unlink", this.full(rel));
    } catch (error) {
      if (error.code !== NO_SUCH_FILE) throw error;
    }
  }

  /** Free bytes, or null when the server doesn't say. The folder may not exist yet. */
  async free() {
    for (let dir = this.root; ; dir = path.posix.dirname(dir)) {
      try {
        const stat = await this.host.call("ext_openssh_statvfs", dir);
        return stat.f_bavail * stat.f_frsize;
      } catch (error) {
        if (error.code !== NO_SUCH_FILE || path.posix.dirname(dir) === dir) return null;
      }
    }
  }

  recover() {
    return this.host.recover();
  }
}
