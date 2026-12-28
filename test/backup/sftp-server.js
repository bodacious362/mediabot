// A small SSH server with SFTP over a real folder, for the tests.
import fs from "node:fs";
import path from "node:path";
import ssh2 from "ssh2";

const { Server, utils } = ssh2;
const { STATUS_CODE, OPEN_MODE } = utils.sftp;

/**
 * Serves `root` as "/". `faults.failReads`: how many reads drop the connection.
 * `faults.failRenames`: how many renames do.
 * `faults.dropEvery`: drop it each time this many bytes were read or written; `faults.moved` counts them all.
 */
export async function startServer(root, { allowedKey }) {
  const hostKey = utils.generateKeyPairSync("ed25519");
  const faults = { failReads: 0, failRenames: 0, dropEvery: 0, moved: 0, logins: 0, offered: [] };
  const clients = new Set();
  const server = new Server({ hostKeys: [hostKey.private] }, client => {
    clients.add(client);
    client.on("error", () => {});
    client.on("close", () => clients.delete(client));
    client.on("authentication", ctx => {
      if (ctx.method !== "publickey") return ctx.reject(["publickey"]);
      if (!ctx.signature) faults.offered.push(ctx.key.data.toString("base64"));
      const key = utils.parseKey(allowedKey);
      if (!key.getPublicSSH().equals(ctx.key.data)) return ctx.reject();
      if (ctx.signature && key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject();
      ctx.accept();
    });
    client.on("ready", () => {
      faults.logins += 1;
      client.on("session", accept => accept().on("sftp", acceptSftp => serve(acceptSftp(), client)));
    });
  });

  function serve(sftp, client) {
    const real = p => path.join(root, path.posix.resolve("/", p));
    const handles = new Map();
    let next = 0;
    const newHandle = value => {
      const id = Buffer.alloc(4);
      id.writeUInt32BE(next++);
      handles.set(id.toString("hex"), value);
      return id;
    };
    const get = handle => handles.get(handle.toString("hex"));
    const attrs = s => ({ mode: s.mode, uid: 0, gid: 0, size: s.size, atime: Math.floor(s.atimeMs / 1000), mtime: Math.floor(s.mtimeMs / 1000) });
    const fail = (id, e) => sftp.status(id, e.code === "ENOENT" ? STATUS_CODE.NO_SUCH_FILE : e.code === "EACCES" ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.FAILURE, e.message);
    const on = (event, handler) => sftp.on(event, (id, ...args) => {
      try {
        handler(id, ...args);
      } catch (e) {
        fail(id, e);
      }
    });
    const moved = n => {
      const before = faults.moved;
      faults.moved += n;
      if (faults.dropEvery && Math.floor(before / faults.dropEvery) !== Math.floor(faults.moved / faults.dropEvery)) client.end();
    };
    const ok = id => sftp.status(id, STATUS_CODE.OK);
    on("REALPATH", (id, p) => sftp.name(id, [{ filename: path.posix.resolve("/", p), longname: "", attrs: {} }]));
    on("OPENDIR", (id, p) => sftp.handle(id, newHandle({ dir: real(p), names: fs.readdirSync(real(p)) })));
    on("READDIR", (id, h) => {
      const { dir, names } = get(h);
      if (!names.length) return sftp.status(id, STATUS_CODE.EOF);
      sftp.name(id, names.splice(0, 50).map(filename => ({ filename, longname: filename, attrs: attrs(fs.lstatSync(path.join(dir, filename))) })));
    });
    on("OPEN", (id, p, flags) => sftp.handle(id, newHandle({ fd: fs.openSync(real(p), flags & OPEN_MODE.TRUNC ? "w" : flags & OPEN_MODE.WRITE ? "r+" : "r") })));
    on("FSTAT", (id, h) => sftp.attrs(id, attrs(fs.fstatSync(get(h).fd))));
    on("STAT", (id, p) => sftp.attrs(id, attrs(fs.statSync(real(p)))));
    on("LSTAT", (id, p) => sftp.attrs(id, attrs(fs.lstatSync(real(p)))));
    on("READ", (id, h, offset, length) => {
      if (faults.failReads > 0) {
        faults.failReads -= 1;
        return client.end();
      }
      const buffer = Buffer.alloc(length);
      const n = fs.readSync(get(h).fd, buffer, 0, length, offset);
      moved(n);
      if (n) sftp.data(id, buffer.subarray(0, n));
      else sftp.status(id, STATUS_CODE.EOF);
    });
    on("WRITE", (id, h, offset, data) => {
      fs.writeSync(get(h).fd, data, 0, data.length, offset);
      moved(data.length);
      ok(id);
    });
    on("CLOSE", (id, h) => {
      const { fd } = get(h);
      if (fd != null) fs.closeSync(fd);
      ok(id);
    });
    on("SETSTAT", (id, p, a) => {
      fs.utimesSync(real(p), a.atime, a.mtime);
      ok(id);
    });
    on("MKDIR", (id, p) => { fs.mkdirSync(real(p)); ok(id); });
    on("RMDIR", (id, p) => { fs.rmdirSync(real(p)); ok(id); });
    on("REMOVE", (id, p) => { fs.unlinkSync(real(p)); ok(id); });
    on("RENAME", (id, from, to) => {
      if (faults.failRenames > 0) {
        faults.failRenames -= 1;
        return client.end();
      }
      if (fs.existsSync(real(to))) return sftp.status(id, STATUS_CODE.FAILURE); // as plain SFTP does
      fs.renameSync(real(from), real(to));
      ok(id);
    });
  }

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const publicKey = utils.parseKey(hostKey.private).getPublicSSH().toString("base64");
  return {
    port, faults,
    allow: publicKey => { allowedKey = publicKey; },
    knownHost: `[127.0.0.1]:${port} ssh-ed25519 ${publicKey}\n`,
    close: () => {
      for (const client of clients) client.end();
      server.close();
    }
  };
}
