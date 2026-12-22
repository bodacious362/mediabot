import test from "node:test";
import assert from "node:assert/strict";
import { excluder } from "../../lib/backup/match.js";
import { buildPlan, windowsNameProblem } from "../../lib/backup/plan.js";
import { parseConfig, parseLocation, updateConfigText } from "../../lib/backup/config.js";
import { isMissingWindowsDrive } from "../../lib/backup/drives.js";
import { decodeFatName, encodeFatName } from "../../lib/fat-names.js";

const f = size => ({ kind: "file", size });
const d = { kind: "dir" };
const link = { kind: "other" };
const tree = entries => new Map(Object.entries(entries));
const dests = items => items.map(i => i.dest);
const rels = items => items.map(i => i.rel);

test("exclude patterns", () => {
  const excluded = excluder(["*.tmp", ".DS_Store", "@eaDir", "logs/*.gz", "/cache/**", "build/", "**/node_modules", "file[0-9].txt", "x[!a].q", "日?"]);
  for (const [rel, dir, want] of [
    ["a.tmp", false, true], ["deep/x/a.tmp", false, true], ["a.tmpx", false, false],
    [".DS_Store", false, true], ["x/.DS_Store", false, true], ["photos/@eaDir", true, true],
    ["logs/a.gz", false, true], ["logs/sub/a.gz", false, false], ["other/logs/a.gz", false, false],
    ["cache", true, true], ["cache/a/b", false, true], ["x/cache", true, false],
    ["build", true, true], ["build", false, false],
    ["a/b/node_modules", true, true], ["node_modules", true, true],
    ["file3.txt", false, true], ["fileX.txt", false, false], ["xb.q", false, true], ["xa.q", false, false],
    ["日本", false, true], ["keep.txt", false, false]
  ]) assert.equal(excluded(rel, dir), want, `${rel} dir=${dir}`);
  assert.throws(() => excluder(["a[bc"]), /unclosed/);
});

test("plan: copy, skip, delete and conflicts", () => {
  const src = tree({
    "same.txt": f(10), "changed.txt": f(20), "new.txt": f(5), sub: d, "sub/new.bin": f(7), newdir: d, "newdir/a": f(1),
    link, fileVsDir: f(3), fileVsDir2: d, "fileVsDir2/x": f(1), keepLocalLink: f(4)
  });
  const dst = tree({
    "same.txt": f(10), "changed.txt": f(21), sub: d, "extra.txt": f(9), olddir: d, "olddir/deep": d, "olddir/deep/z": f(2),
    fileVsDir: d, "fileVsDir/inner": f(1), fileVsDir2: f(5), mylink: link, keepLocalLink: link
  });
  const p = buildPlan(src, dst, { del: true });
  assert.deepEqual(rels(p.copies), ["changed.txt", "new.txt", "newdir/a", "sub/new.bin"]);
  assert.deepEqual(rels(p.mkdirs), ["newdir"]);
  assert.deepEqual(dests(p.deletes), ["extra.txt", "olddir/deep/z", "olddir/deep", "olddir"]);
  assert.deepEqual(rels(p.conflicts), ["fileVsDir", "fileVsDir2", "keepLocalLink"]);
  assert.deepEqual([p.skipped, p.skippedBytes, p.links, p.copyBytes, p.deleteFiles, p.deleteBytes], [1, 10, 1, 33, 2, 11]);
  assert.equal(buildPlan(tree({}), tree({ x: f(1) })).deletes.length, 0);
});

test("plan: what the source has a link for is left alone", () => {
  const p = buildPlan(tree({ l: link }), tree({ l: d, "l/precious": f(1) }), { del: true });
  assert.equal(p.deletes.length + p.copies.length, 0);
});

test("plan: a destination that ignores case", () => {
  const p = buildPlan(tree({ "Photo.JPG": f(5), "a.txt": f(1), "A.txt": f(2) }), tree({ "photo.jpg": f(5) }), { del: true, caseInsensitive: true });
  assert.equal(p.copies.length + p.deletes.length, 0);
  assert.deepEqual(rels(p.conflicts), ["A.txt", "a.txt"]);
  assert.equal(p.skipped, 1);
});

test("plan: names a FAT drive can't store, there and back", () => {
  const src = tree({ "What?": d, "What?/a: b.mkv": f(3), "What?/new.": f(1) });
  const usb = tree({ "What？": d, "What？/a： b.mkv": f(3) });
  const to = buildPlan(src, usb, { del: true, mapName: encodeFatName, caseInsensitive: true });
  assert.deepEqual([to.skipped, dests(to.copies), to.deletes.length], [1, ["What？/new．"], 0]);
  const from = buildPlan(usb, src, { mapName: decodeFatName });
  assert.deepEqual([from.skipped, from.copies.length], [1, 0]);
  const both = buildPlan(tree({ "a?": f(1), "a？": f(2) }), tree({}), { mapName: encodeFatName });
  assert.deepEqual([both.copies.length, both.conflicts.length], [0, 2]);
});

test("names Windows can't store", () => {
  for (const bad of ["a:b", "dir/CON", "con.txt", "x/trailing.", "q?", "trail "]) assert.ok(windowsNameProblem(bad), bad);
  for (const good of ["normal.txt", "dir/sub/file", "CONSOLE.txt", ".hidden", "ünïcode/日本"]) assert.equal(windowsNameProblem(good), null);
});

test("locations", () => {
  const ssh = text => { const { user, host, path } = parseLocation(text, "linux"); return [user, host, path]; };
  assert.deepEqual(ssh("nas:/volume1/photos"), ["", "nas", "/volume1/photos"]);
  assert.deepEqual(ssh("bob@10.0.0.5:/var/log/"), ["bob", "10.0.0.5", "/var/log"]);
  assert.deepEqual(ssh("me@[::1]:/srv"), ["me", "::1", "/srv"]);
  assert.deepEqual(ssh("host:~/data"), ["", "host", "data"]);
  assert.deepEqual(ssh("host:~"), ["", "host", "."]);
  assert.deepEqual(ssh("host:relative/dir"), ["", "host", "relative/dir"]);
  assert.deepEqual(ssh("host:/weird@name"), ["", "host", "/weird@name"]);
  assert.deepEqual(parseLocation("/mnt/MEDIA/../x/", "linux"), { kind: "local", path: "/mnt/x" });
  assert.deepEqual(parseLocation("D:/Movies", "win32"), { kind: "local", path: "D:\\Movies" });
  for (const bad of ["nohostpath", "host:", ":/path", "@host:/p", "./logs", "D:/Movies", ""]) {
    assert.throws(() => parseLocation(bad, "linux"), undefined, bad);
  }
});

const TWO = `
defaults:
  workers: 2 # not too many
  delete_from_destination: true
  exclude: ["*.tmp"]
ssh:
  connect_timeout: 5s # short
jobs:
  - source: nas:/volume1/photos # the originals
    destination: /mnt/usb/A/photos
  - name: logs
    source: /mnt/MEDIA/logs
    destination: deploy@host:/logs
    delete_from_destination: false
    workers: 8
    port: 2222
    exclude: ["*.gz"]
`;

test("config: defaults and overrides", () => {
  const { jobs: [a, b], ssh } = parseConfig(TWO);
  assert.equal(ssh.connectTimeout, 5000);
  assert.deepEqual([a.name, a.workers, a.del, a.destination.kind], ["photos", 2, true, "local"]);
  assert.deepEqual([b.name, b.workers, b.del, b.destination.port, b.destination.user], ["logs", 8, false, 2222, "deploy"]);
  assert.deepEqual(b.exclude, ["*.tmp", "*.gz"]);
  const plain = parseConfig("jobs: [{source: /a, destination: /b}, {source: 'nas:/z', destination: /c}]");
  assert.deepEqual(plain.jobs.map(j => j.workers), [1, 4]);
});

test("config: errors", () => {
  for (const [name, text] of Object.entries({
    "unknown key": "jobs: [{source: 'nas:/a', destination: /x, delet_from_destination: true}]",
    "no jobs": "jobs: []",
    "empty file": "",
    "no source": "jobs: [{destination: /x}]",
    "not yaml": "jobs: [",
    "wrong type": "jobs: [{source: 'nas:/a', destination: /x, delete_from_destination: 'yes'}]",
    "duplicate name": "jobs: [{source: 'nas:/a', destination: /x}, {source: 'nas2:/a', destination: /y}]",
    "overlapping deletes": "jobs: [{name: a, source: 'nas:/a', destination: /d, delete_from_destination: true}, {name: b, source: 'nas:/b', destination: /d/sub}]",
    "destination in source": "jobs: [{source: /a, destination: /a/b}]",
    "bad workers": "jobs: [{source: 'nas:/a', destination: /x, workers: 0}]",
    "bad pattern": "jobs: [{source: 'nas:/a', destination: /x, exclude: ['a[']}]"
  })) assert.throws(() => parseConfig(text), undefined, name);
  parseConfig("jobs: [{name: a, source: 'nas:/a', destination: /d}, {name: b, source: 'nas:/b', destination: /d/sub}]");
});

test("config: saving the form keeps comments", () => {
  const { spec } = parseConfig(TWO);
  spec.defaults.workers = 3;
  delete spec.defaults.exclude;
  spec.jobs[1].name = "log files";
  const text = updateConfigText(TWO, spec);
  for (const comment of ["# not too many", "# short", "# the originals"]) assert.ok(text.includes(comment), text);
  assert.deepEqual(parseConfig(text).spec, spec);
  spec.jobs.push({ name: "c", source: "/a", destination: "/b" });
  delete spec.ssh;
  assert.deepEqual(parseConfig(updateConfigText(TWO, spec)).spec, spec);
  assert.deepEqual(parseConfig(updateConfigText("", spec)).spec, spec);
});

test("a Windows drive that Docker Desktop doesn't see", () => {
  for (const missing of ["/dev/sde[/mnt/host/d]", "/dev/sde[/run/desktop/mnt/host/e/x]"]) assert.ok(isMissingWindowsDrive(missing), missing);
  for (const real of ["D:\\", "C:\\[/Users/me]", "/dev/sdb1", "/dev/sdb1[/mnt/hostel]"]) assert.ok(!isMissingWindowsDrive(real), real);
});
