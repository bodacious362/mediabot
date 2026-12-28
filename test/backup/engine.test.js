import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ssh2 from "ssh2";
import { parse } from "yaml";
import { parseConfig } from "../../lib/backup/config.js";
import { runJobs } from "../../lib/backup/engine.js";
import { LocalFolder } from "../../lib/backup/local.js";
import { RemoteFolder, SshHost } from "../../lib/backup/remote.js";
import { createKey, knownKeys, sshConfigFor } from "../../lib/backup/ssh.js";
import { resumeAt } from "../../lib/backup/partial.js";
import { CopyStatus } from "../../lib/backup/status.js";
import { startServer } from "./sftp-server.js";

const key = ssh2.utils.generateKeyPairSync("ed25519");
const wrongKey = ssh2.utils.generateKeyPairSync("ed25519");

async function write(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
}

async function list(root) {
  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter(e => e.isFile()).map(e => path.relative(root, path.join(e.parentPath, e.name)).replaceAll("\\", "/")).sort();
}

const read = (root, rel) => fs.readFile(path.join(root, rel), "utf8");
const exists = file => fs.lstat(file).then(() => true, () => false);

/** A folder with src/ and dst/, and an SSH server whose "/" it is. */
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "backup-test-"));
  const sshDir = path.join(root, "ssh");
  await write(sshDir, { good: key.private, wrong: wrongKey.private });
  for (const name of ["src", "dst"]) await fs.mkdir(path.join(root, name));
  const server = await startServer(root, { allowedKey: key.public });
  await write(sshDir, {
    known_hosts: server.knownHost,
    config: `Host other\n  HostName 1.2.3.4\nHost box\n  HostName 127.0.0.1\n  Port ${server.port}\n  User me\n  IdentityFile ~/.ssh/good\n  IdentitiesOnly yes\n`
  });
  process.env.BACKUP_SSH_DIR = sshDir;
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) host.close();
    server.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function run(job, options = {}) {
    const { jobs, ssh } = parseConfig(JSON.stringify({
      ssh: options.ssh,
      jobs: (Array.isArray(job) ? job : [job]).map((j, i) => ({ name: `job${i}`, workers: 3, ...j }))
    }));
    const events = [];
    const open = async location => {
      const folder = location.kind === "local" ? new LocalFolder(location.path, options.local) : (() => {
        const host = new SshHost(location, ssh, options.signal);
        hosts.push(host);
        return new RemoteFolder(host, location.path);
      })();
      return options.wrap ? options.wrap(folder, location) : folder;
    };
    const summaries = await runJobs(jobs, {
      retryDelay: 1, open,
      ...options,
      emit: (event, data) => {
        events.push([event, structuredClone(data)]);
        options.onEvent?.(event, data);
      }
    });
    return { summaries, summary: summaries[0], events, lines: events.filter(e => e[0] === "line").map(e => e[1].text) };
  }
  return { root, src: path.join(root, "src"), dst: path.join(root, "dst"), server, run };
}

const BIG = Buffer.alloc(3_000_001, "0123456789abcdef").toString();

for (const [name, remoteSource, remoteDest] of [["local → local", 0, 0], ["remote → local", 1, 0], ["local → remote", 0, 1]]) {
  test(`mirror ${name}`, async t => {
    const { src, dst, run } = await setup(t);
    await write(src, { "same.txt": "hello", "changed.txt": "new content", "sub/deep/new.bin": BIG, "empty.txt": "", "skip.tmp": "x" });
    await fs.mkdir(path.join(src, "emptydir"));
    await fs.utimes(path.join(src, "changed.txt"), 1_600_000_000, 1_600_000_000);
    await write(dst, {
      "same.txt": "HELLO", "changed.txt": "old", "extra.txt": "bye", "olddir/x/y.txt": "bye", "keep.tmp": "excluded",
      ".supercopy-tmp/part-1": "left over"
    });
    const job = {
      source: remoteSource ? "box:/src" : src, destination: remoteDest ? "box:/dst" : dst,
      delete_from_destination: true, exclude: ["*.tmp"]
    };
    const { summary, events } = await run(job);
    assert.equal(summary.error, "");
    assert.deepEqual([summary.ok, summary.copied, summary.skipped, summary.deleted], [true, 3, 1, 2]);
    assert.deepEqual(await list(dst), ["changed.txt", "empty.txt", "keep.tmp", "same.txt", "sub/deep/new.bin"]);
    assert.equal(await read(dst, "same.txt"), "HELLO");
    assert.equal(await read(dst, "changed.txt"), "new content");
    assert.ok(await read(dst, "sub/deep/new.bin") === BIG, "content differs");
    assert.equal((await fs.stat(path.join(dst, "changed.txt"))).mtimeMs, 1_600_000_000_000);
    assert.ok(await exists(path.join(dst, "emptydir")));
    for (const gone of ["olddir", ".supercopy-tmp"]) assert.ok(!(await exists(path.join(dst, gone))), gone);
    assert.deepEqual([summary.filesAfter, summary.bytesAfter], [4, 5 + 11 + BIG.length]);
    const last = events.filter(e => e[0] === "progress").at(-1)[1];
    assert.deepEqual([last.percent, last.filesDone, last.jobs[0].status], [100, 3, "done"]);

    const again = await run(job);
    assert.deepEqual([again.summary.copied, again.summary.deleted, again.summary.skipped], [0, 0, 4]);
  });
}

test("syncing one folder leaves the others alone", async t => {
  const { src, dst, run } = await setup(t);
  await write(src, { "A/1.txt": "new", "A/sub/2.txt": "changed", "B/1.txt": "b", "root.txt": "r" });
  await write(dst, { "A/sub/2.txt": "old", "A/extra.txt": "x", "B/extra.txt": "x", "Gone/z.txt": "z", "extra.txt": "x" });
  for (const source of [src, "box:/src"]) {
    const job = { source, destination: dst, delete_from_destination: true };
    let found;
    await run(job, { dryRun: true, onCompared: (_, folders) => { found = folders; } });
    if (source === src) {
      assert.deepEqual(found.map(g => [g.folder, g.copies, g.deletes]), [["", 1, 1], ["A", 2, 1], ["B", 1, 1], ["Gone", 0, 1]]);
      assert.deepEqual(found.find(g => g.folder === "A").files.map(f => [f.type, f.path]), [["new", "1.txt"], ["delete", "extra.txt"], ["changed", "sub/2.txt"]]);
      const { summary } = await run(job, { folder: "A" });
      assert.deepEqual([summary.ok, summary.copied, summary.deleted], [true, 2, 1]);
      assert.deepEqual(await list(dst), ["A/1.txt", "A/sub/2.txt", "B/extra.txt", "Gone/z.txt", "extra.txt"]);
    } else {
      // A folder that is gone from the source is deleted: the source as a whole isn't empty.
      assert.equal((await run(job, { folder: "Gone" })).summary.deleted, 1);
      assert.deepEqual(await list(dst), ["A/1.txt", "A/sub/2.txt", "B/extra.txt", "extra.txt"]);
      const { summary } = await run(job, { folder: "" });
      assert.deepEqual([summary.copied, summary.deleted], [1, 1]);
      assert.deepEqual(await list(dst), ["A/1.txt", "A/sub/2.txt", "B/extra.txt", "root.txt"]);
    }
  }
  await fs.rm(src, { recursive: true });
  await fs.mkdir(src);
  assert.match((await run({ source: src, destination: dst, delete_from_destination: true }, { folder: "A" })).summary.deletesSkipped, /empty/);
});

test("syncing one folder of a drive that ignores case", async t => {
  const { src, dst, run } = await setup(t);
  await write(src, { "What！/a.txt": "a" });
  await write(dst, { "what！/b.txt": "b", "Other/c.txt": "c" });
  const { summary } = await run({ source: "box:/src", destination: dst, delete_from_destination: true }, { folder: "WHAT！", local: { fat: true } });
  assert.deepEqual([summary.copied, summary.deleted], [1, 1]);
});

test("a dry run changes nothing", async t => {
  const { src, dst, run } = await setup(t);
  await write(src, { "a.txt": "a" });
  await write(dst, { "extra.txt": "x" });
  const { summary, lines } = await run({ source: src, destination: dst, delete_from_destination: true }, { dryRun: true });
  assert.ok(summary.ok && summary.dryRun);
  assert.deepEqual(await list(dst), ["extra.txt"]);
  assert.ok(lines.some(l => l.startsWith("would copy job0/a.txt")) && lines.includes("would delete job0/extra.txt"));
});

test("an empty source deletes nothing, unless allowed", async t => {
  const { src, dst, run } = await setup(t);
  await write(dst, { "precious.txt": "x" });
  const job = { source: src, destination: dst, delete_from_destination: true };
  const { summary } = await run(job);
  assert.match(summary.deletesSkipped, /empty/);
  assert.deepEqual(await list(dst), ["precious.txt"]);
  assert.equal((await run(job, { allowEmptySource: true })).summary.deleted, 1);
});

test("a missing source fails and deletes nothing", async t => {
  const { root, dst, run } = await setup(t);
  await write(dst, { "precious.txt": "x" });
  for (const source of [path.join(root, "nope"), "box:/nope"]) {
    const { summary } = await run({ source, destination: dst, delete_from_destination: true }, { allowEmptySource: true });
    assert.ok(!summary.ok && summary.error);
  }
  assert.deepEqual(await list(dst), ["precious.txt"]);
});

test("an incomplete listing copies but deletes nothing", async t => {
  const { src, dst, run } = await setup(t);
  await write(src, { "a.txt": "a" });
  await write(dst, { "extra.txt": "x" });
  const { summary } = await run({ source: src, destination: dst, delete_from_destination: true }, {
    wrap: (folder, location) => {
      if (location.path !== src) return folder;
      const walk = folder.walk.bind(folder);
      folder.walk = async o => ({ ...await walk(o), errors: ["secret: permission denied"] });
      return folder;
    }
  });
  assert.match(summary.deletesSkipped, /incomplete/);
  assert.equal(summary.copied, 1);
  assert.ok(!summary.ok);
  assert.deepEqual(await list(dst), ["a.txt", "extra.txt"]);
});

test("a dropped connection is retried", async t => {
  const { src, dst, server, run } = await setup(t);
  await write(src, { "a.bin": BIG, "b.txt": "b" });
  server.faults.failReads = 1;
  const { summary, events } = await run({ source: "box:/src", destination: dst, workers: 1 });
  assert.deepEqual([summary.ok, summary.copied], [true, 2]);
  assert.ok(server.faults.logins >= 2);
  assert.ok(await read(dst, "a.bin") === BIG);
  assert.equal(events.filter(e => e[0] === "progress").at(-1)[1].bytesCopied, BIG.length + 1);
});

// Every 64 KB is different, so that a part at the wrong place shows.
function bigFile(size) {
  const buffer = Buffer.alloc(size, "0123456789abcdef");
  for (let at = 0; at + 4 <= size; at += 65536) buffer.writeUInt32LE(at, at);
  return buffer;
}

for (const [name, source, destination] of [["remote → local", "box:/src", ""], ["local → remote", "", "box:/dst"]]) {
  test(`big files go on after each lost connection, ${name}`, async t => {
    const { root, src, dst, server, run } = await setup(t);
    const contents = { "a.bin": bigFile(30_000_001), "b.bin": bigFile(25_000_000) };
    await write(src, contents);
    server.faults.dropEvery = 10_000_000; // what is under way is lost: up to 2 MB per file
    const status = new CopyStatus(path.join(root, "status.yaml"));
    const { summary, lines, events } = await run({ source: source || src, destination: destination || dst, workers: 2 }, { status });
    assert.deepEqual([summary.error, summary.copied], ["", 2]);
    for (const [file, content] of Object.entries(contents)) assert.ok(content.equals(await fs.readFile(path.join(dst, file))), file);
    assert.ok(server.faults.logins > 5, String(server.faults.logins));
    assert.ok(lines.some(l => l.startsWith("resuming")));
    assert.equal(events.filter(e => e[0] === "progress").at(-1)[1].bytesCopied, 55_000_001);
    assert.ok(!(await exists(path.join(dst, ".supercopy-tmp"))));
  });

  test(`the next run goes on with a big file, ${name}`, async t => {
    const { src, dst, server, run } = await setup(t);
    const content = bigFile(50_000_000);
    await write(src, { "a.bin": content });
    const job = { source: source || src, destination: destination || dst };
    const stop = async () => {
      const abort = new AbortController();
      server.faults.moved = 0;
      const timer = setInterval(() => { if (server.faults.moved > 35_000_000) abort.abort(); }, 1);
      await assert.rejects(run(job, { signal: abort.signal }), { name: "AbortError" }).finally(() => clearInterval(timer));
    };
    await stop();
    assert.equal((await list(dst)).length, 1);
    assert.ok(!(await exists(path.join(dst, "a.bin"))));
    server.faults.moved = 0;
    const { summary, lines } = await run(job);
    assert.ok(summary.ok && lines.some(l => l.startsWith("resuming job0/a.bin")));
    assert.ok(server.faults.moved < 45_000_000, String(server.faults.moved));
    assert.ok(content.equals(await fs.readFile(path.join(dst, "a.bin"))));

    // Another version of the file starts over, and what there was of the old one is deleted.
    await fs.rm(path.join(dst, "a.bin"));
    await stop();
    const changed = Buffer.from(content).fill("x", 0, 1000);
    await write(src, { "a.bin": changed });
    await fs.utimes(path.join(src, "a.bin"), 1_600_000_000, 1_600_000_000);
    const again = await run(job);
    assert.ok(again.summary.ok && !again.lines.some(l => l.startsWith("resuming")));
    assert.ok(changed.equals(await fs.readFile(path.join(dst, "a.bin"))));
    assert.deepEqual(await list(dst), ["a.bin"]);
  });
}

test("status.yaml: a stopped file goes on exactly where it was", async t => {
  const { root, src, dst, server, run } = await setup(t);
  const content = bigFile(30_000_000);
  await write(src, { "a.bin": content });
  const file = path.join(root, "status.yaml");
  const job = { source: "box:/src", destination: dst };
  const abort = new AbortController();
  const timer = setInterval(() => { if (server.faults.moved > 12_000_000) abort.abort(); }, 1);
  await assert.rejects(run(job, { signal: abort.signal, status: await new CopyStatus(file).load() }), { name: "AbortError" }).finally(() => clearInterval(timer));
  const [entry] = parse(await fs.readFile(file, "utf8")).incomplete;
  const [part] = await list(dst);
  assert.deepEqual([entry.job, entry.file, entry.size, entry.destination], ["job0", "a.bin", 30_000_000, dst]);
  assert.equal(entry.done, (await fs.stat(path.join(dst, part))).size);
  assert.ok(entry.done > 5_000_000, String(entry.done));

  server.faults.moved = 0;
  const { summary } = await run(job, { status: await new CopyStatus(file).load() });
  assert.deepEqual([summary.ok, server.faults.moved], [true, content.length - entry.done]);
  assert.ok(content.equals(await fs.readFile(path.join(dst, "a.bin"))));
  assert.deepEqual(parse(await fs.readFile(file, "utf8")).incomplete, []);

  await fs.writeFile(file, "incomplete: [}");
  assert.equal((await new CopyStatus(file).load()).done(dst, entry.part), undefined);
});

for (const canFlush of [true, false]) {
  test(`status.yaml: an upload to a server that can${canFlush ? "" : "'t"} flush`, async t => {
    const { root, src, dst, server, run } = await setup(t);
    const content = bigFile(40_000_000);
    await write(src, { "a.bin": content });
    const status = new CopyStatus(path.join(root, "status.yaml"));
    const abort = new AbortController();
    // The test server has no fsync, so a server's answer to it is made up here.
    const wrap = (folder, location) => {
      if (location.kind === "local" || !canFlush) return folder;
      const call = folder.host.call.bind(folder.host);
      folder.host.call = (method, ...args) => (method === "ext_openssh_fsync" ? call("fstat", ...args) : call(method, ...args));
      return folder;
    };
    const timer = setInterval(() => { if (server.faults.moved > 30_000_000) abort.abort(); }, 1);
    const job = { source: src, destination: "box:/dst" };
    await assert.rejects(run(job, { signal: abort.signal, status, wrap }), { name: "AbortError" }).finally(() => clearInterval(timer));
    const [entry] = parse(await fs.readFile(status.file, "utf8")).incomplete;
    const { size } = await fs.stat(path.join(dst, (await list(dst))[0]));
    assert.equal(entry.done, canFlush ? size : 0);
    server.faults.moved = 0;
    assert.ok((await run(job, { status, wrap })).summary.ok);
    assert.equal(server.faults.moved, content.length - (canFlush ? size : size - 24 * 1024 * 1024));
    assert.ok(content.equals(await fs.readFile(path.join(dst, "a.bin"))));
  });
}

test("where a half-copied file goes on", () => {
  const MB = 1024 * 1024;
  assert.equal(resumeAt(100 * MB, 200 * MB), 76 * MB); // nothing known: the end may be damaged
  assert.equal(resumeAt(100 * MB, 200 * MB, undefined, 95 * MB), 95 * MB);
  assert.equal(resumeAt(100 * MB, 200 * MB, undefined, 10 * MB), 76 * MB);
  assert.equal(resumeAt(100 * MB, 200 * MB, undefined, 150 * MB), 76 * MB); // about another file
  assert.equal(resumeAt(100 * MB, 200 * MB, 98 * MB, 95 * MB), 98 * MB);
  assert.equal(resumeAt(300 * MB, 200 * MB, undefined, 95 * MB), 0);
});

test("a connection lost before the last step doesn't cost the whole file", async t => {
  const { src, dst, server, run } = await setup(t);
  const content = bigFile(3_000_000);
  await write(src, { "a.bin": content });
  server.faults.failRenames = 1;
  const { summary } = await run({ source: src, destination: "box:/dst" });
  assert.deepEqual([summary.ok, summary.copied, server.faults.moved], [true, 1, content.length]);
  assert.ok(content.equals(await fs.readFile(path.join(dst, "a.bin"))));
});

test("a file that keeps failing is given up; the others are copied and nothing is deleted", async t => {
  const { src, dst, run } = await setup(t);
  await write(src, { "a.txt": "abc", "b.txt": "b" });
  await write(dst, { "extra.txt": "x" });
  let tries = 0;
  const { summary } = await run({ source: src, destination: dst, delete_from_destination: true }, {
    wrap: folder => {
      const open = folder.open.bind(folder);
      folder.open = rel => {
        if (rel !== "a.txt") return open(rel);
        tries += 1;
        throw new Error("broken");
      };
      return folder;
    }
  });
  assert.deepEqual([summary.ok, summary.failed, summary.copied, summary.deleted, tries], [false, 1, 1, 0, 3]);
});

test("cancelling stops, and leaves no partial small files", async t => {
  const { src, dst, run } = await setup(t);
  await write(src, Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.bin`, "z".repeat(200_000)])));
  const abort = new AbortController();
  await assert.rejects(run({ source: "box:/src", destination: dst, workers: 2 }, {
    signal: abort.signal,
    onEvent: (event, data) => { if (event === "line" && data.text.startsWith("copied")) abort.abort(); }
  }), { name: "AbortError" });
  const files = await list(dst);
  assert.ok(files.length > 0 && files.length < 30);
  assert.ok(!(await exists(path.join(dst, ".supercopy-tmp"))));
});

test("one job failing doesn't stop the next", async t => {
  const { root, src, dst, run } = await setup(t);
  await write(src, { "a.txt": "a" });
  const { summaries } = await run([{ source: path.join(root, "nope"), destination: path.join(root, "x") }, { source: src, destination: dst }]);
  assert.deepEqual(summaries.map(s => s.ok), [false, true]);
  assert.deepEqual(await list(dst), ["a.txt"]);
});

test("a full drive stops the run; too little space is reported first", async t => {
  const { src, dst, run } = await setup(t);
  await write(src, { "a.txt": "abc", "b.txt": "b" });
  const events = [];
  await assert.rejects(run({ source: src, destination: dst }, {
    local: { free: async () => 1 },
    onEvent: (event, data) => events.push([event, structuredClone(data)]),
    wrap: folder => {
      folder.put = async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
      return folder;
    }
  }), { code: "ENOSPC" });
  assert.equal(events.find(e => e[0] === "preflight")[1].fits, false);
});

test("a drive's own files are neither copied nor deleted", async t => {
  const { src, dst, run } = await setup(t);
  await write(src, { "a.txt": "a" });
  await write(dst, { "backup.log": "{}", "extra.txt": "x" });
  await run({ source: src, destination: dst, delete_from_destination: true }, { local: { isDriveRoot: true } });
  assert.deepEqual(await list(dst), ["a.txt", "backup.log"]);
});

test("ssh: only a known host is trusted, and only named keys are offered", async t => {
  const { src, dst, root, server, run } = await setup(t);
  await write(src, { "a.txt": "a" });
  const job = { source: "box:/src", destination: dst };
  assert.ok((await run(job)).summary.ok);
  assert.equal(server.faults.offered.length, 1);

  const hosts = path.join(root, "ssh", "known_hosts");
  await fs.writeFile(hosts, "");
  assert.match((await run(job)).summary.error, /not in known_hosts.*SHA256:/);
  const other = ssh2.utils.parseKey(wrongKey.public).getPublicSSH().toString("base64");
  await fs.writeFile(hosts, `[127.0.0.1]:${server.port} ssh-ed25519 ${other}\n`);
  assert.match((await run(job)).summary.error, /HOST KEY MISMATCH/);
  assert.ok((await run(job, { ssh: { insecure_ignore_host_key: true } })).summary.ok);

  await fs.writeFile(hosts, server.knownHost);
  const direct = { source: "me@127.0.0.1:/src", port: server.port, destination: dst };
  assert.match((await run(direct, { ssh: { use_agent: false, identity_files: ["~/.ssh/wrong"] } })).summary.error, /rejected the login/);
  assert.match((await run(direct, { ssh: { use_agent: false, identity_files: ["~/.ssh/none"] } })).summary.error, /does not exist/);
  assert.ok((await run(direct, { ssh: { use_agent: false, identity_files: ["~/.ssh/good"] } })).summary.ok);
});

test("ssh: a backup's own key, and the usual ones while it isn't allowed yet", async t => {
  const { src, dst, root, server } = await setup(t);
  await write(src, { "a.txt": "a" });
  const ssh = { identityFiles: [], useAgent: false, knownHosts: "", connectTimeout: 5000, ownKey: path.join(root, "keys", "My backup") };
  await createKey(ssh.ownKey, "mediabot-test");
  await assert.rejects(createKey(ssh.ownKey, "again"), { code: "EEXIST" });
  const login = async (allowed, location) => {
    server.faults.offered.length = 0;
    server.allow(allowed);
    const host = new SshHost({ user: "me", port: server.port, host: "127.0.0.1", ...location }, ssh);
    try {
      return (await host.call("readdir", "/src")).length;
    } finally {
      host.close();
    }
  };
  const own = await fs.readFile(`${ssh.ownKey}.pub`, "utf8");
  assert.match(own, /^ssh-ed25519 \S+ mediabot-test\n$/);
  assert.equal(await login(own), 1);
  assert.equal(server.faults.offered.length, 1);
  await fs.rename(path.join(root, "ssh", "good"), path.join(root, "ssh", "id_ed25519"));
  assert.equal(await login(key.public), 1);
  assert.equal(server.faults.offered.length, 2);
});

test("ssh: config and known_hosts files", async t => {
  const { root } = await setup(t);
  const file = path.join(root, "ssh", "config");
  await write(root, { "ssh/extra": "Host nas\n  User fromextra\n" });
  await fs.writeFile(file, 'Include ex*\nHost *.lan !bad.lan nas\n  Port=2200\n  IdentityFile "~/.ssh/my key"\nHost *\n  User last\n  Port 1\n  IdentityFile b\n');
  assert.deepEqual(sshConfigFor("nas", file), { identityfile: ["~/.ssh/my key", "b"], user: "fromextra", port: "2200" });
  assert.equal(sshConfigFor("bad.lan", file).port, "1");
  // From: ssh-keygen -H on "example.com ssh-ed25519 AAAA"
  const { createHmac } = await import("node:crypto");
  const salt = Buffer.from("salt");
  const hash = createHmac("sha1", salt).update("example.com").digest("base64");
  const text = `# c\n|1|${salt.toString("base64")}|${hash} ssh-ed25519 AAAA\n@revoked *.com ssh-rsa BBBB\n@cert-authority * ssh-rsa CCCC\n`;
  assert.deepEqual(knownKeys(text, "example.com", 22).map(k => [k.type, k.revoked]), [["ssh-ed25519", false], ["ssh-rsa", true]]);
  assert.equal(knownKeys(text, "example.org", 22).length, 0);
});
