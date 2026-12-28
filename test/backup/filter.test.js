import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseConfig } from "../../lib/backup/config.js";
import { runJobs } from "../../lib/backup/engine.js";
import { LocalFolder } from "../../lib/backup/local.js";
import { holdsBackFrom, titlesHeldBack, withoutTitles } from "../../lib/backup/filter.js";
import { formatInfoYaml, parseInfoDoc } from "../../lib/info-yaml.js";

const f = { kind: "file", size: 1 };
const d = { kind: "dir" };

test("holdsBackFrom: only false under this server's label holds a title back", () => {
  const held = "name: X\nfilter:\n  lattepanda: false\n";
  assert.equal(holdsBackFrom(held, "lattepanda"), true);
  assert.equal(holdsBackFrom(held, "LattePanda"), true, "labels don't depend on case");
  assert.equal(holdsBackFrom(held, "otherbox"), false);
  assert.equal(holdsBackFrom("filter:\n  lattepanda: true\n", "lattepanda"), false);
  assert.equal(holdsBackFrom("filter:\n  lattepanda: null\n", "lattepanda"), false);
  assert.equal(holdsBackFrom("name: X\n", "lattepanda"), false);
  assert.equal(holdsBackFrom("filter: false\n", "lattepanda"), false, "a filter that is not a list of servers");
});

test("the filter survives being read and written again", () => {
  const text = "name: X\nfilter:\n  lattepanda: false\n  otherbox: true\n";
  const { data, comments, whole } = parseInfoDoc(text);
  assert.equal(whole, true);
  const again = parseInfoDoc(formatInfoYaml(data, comments)).data;
  assert.deepEqual(again.filter, { lattepanda: false, otherbox: true });
});

test("titlesHeldBack finds the folders of titles, including a show and its episodes", async () => {
  const tree = new Map(Object.entries({
    Movies: d,
    "Movies/Held (2000)": d, "Movies/Held (2000)/info.yaml": f, "Movies/Held (2000)/Held.mkv": f,
    "Movies/Open (2001)": d, "Movies/Open (2001)/info.yaml": f, "Movies/Open (2001)/Open.mkv": f,
    "Show": d, "Show/info.yaml": f, "Show/Season 1": d, "Show/Season 1/e01.mkv": f,
    "loose.mkv": f
  }));
  const texts = {
    "Movies/Held (2000)/info.yaml": "filter:\n  lattepanda: false\n",
    "Movies/Open (2001)/info.yaml": "filter:\n  lattepanda: true\n",
    "Show/info.yaml": "filter:\n  lattepanda: false\n"
  };
  const held = await titlesHeldBack(tree, "lattepanda", async rel => texts[rel]);
  assert.deepEqual([...held].sort(), ["Movies/Held (2000)", "Show"]);

  const left = withoutTitles(tree, held);
  assert.deepEqual([...left.keys()].sort(), [
    "Movies", "Movies/Open (2001)", "Movies/Open (2001)/Open.mkv", "Movies/Open (2001)/info.yaml", "loose.mkv"
  ]);
  assert.equal(tree.size, 12, "the tree it was given is not changed");
});

test("a copy into the media drive leaves held titles alone, and copies the rest", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "filter-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const src = path.join(root, "src");
  const dst = path.join(root, "dst");
  const put = async (base, files) => {
    for (const [rel, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(base, rel)), { recursive: true });
      await fs.writeFile(path.join(base, rel), content);
    }
  };
  await put(src, {
    "Movies/Held (2000)/info.yaml": "filter:\n  lattepanda: false\n",
    "Movies/Held (2000)/Held.mkv": "held",
    "Movies/Open (2001)/info.yaml": "filter:\n  lattepanda: true\n",
    "Movies/Open (2001)/Open.mkv": "open",
    "Show/info.yaml": "filter:\n  lattepanda: false\n",
    "Show/Season 1/e01.mkv": "episode"
  });
  // What the destination already has: a held title's copy (removed), a title held only by its own copy there
  // (removed), and a file only it has (removed by the mirror).
  await put(dst, {
    "Movies/Held (2000)/old.mkv": "old",
    "Movies/Gone (1999)/info.yaml": "filter:\n  lattepanda: false\n",
    "Movies/Gone (1999)/Gone.mkv": "gone",
    "extra.txt": "extra"
  });

  async function run(label) {
    const { jobs } = parseConfig(JSON.stringify({ jobs: [{ name: "copy", source: src, destination: dst, delete_from_destination: true }] }));
    const job = { ...jobs[0], receiverLabel: label };
    const [summary] = await runJobs([job], {
      open: async location => new LocalFolder(location.path),
      emit: () => {},
      retryDelay: 1
    });
    return summary;
  }

  const summary = await run("lattepanda");
  assert.equal(summary.ok, true);
  assert.equal(summary.heldBack, 3);
  assert.equal(await fs.readFile(path.join(dst, "Movies/Open (2001)/Open.mkv"), "utf8"), "open");
  await assert.rejects(fs.access(path.join(dst, "Movies/Held (2000)/old.mkv")), "a held title already there is removed");
  await assert.rejects(fs.access(path.join(dst, "Movies/Gone (1999)")), "a title held by its copy there is removed");
  assert.equal(summary.heldBack, 3);
  await assert.rejects(fs.access(path.join(dst, "Movies/Held (2000)/Held.mkv")));
  await assert.rejects(fs.access(path.join(dst, "Show")));
  await assert.rejects(fs.access(path.join(dst, "extra.txt")), "the rest of the destination is still mirrored");

  // Without this server's label nothing is held back.
  const all = await run(null);
  assert.equal(all.heldBack, 0);
  assert.equal(await fs.readFile(path.join(dst, "Movies/Held (2000)/Held.mkv"), "utf8"), "held");
  assert.equal(await fs.readFile(path.join(dst, "Show/Season 1/e01.mkv"), "utf8"), "episode");
});
