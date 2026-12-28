import test from "node:test";
import assert from "node:assert/strict";
import { walkTree } from "../../lib/backup/walk.js";

test("a folder that never answers is given up on; the rest of the tree is still listed", async () => {
  const listings = {
    "": [{ name: "a", kind: "dir" }, { name: "b", kind: "dir" }, { name: "top.mkv", kind: "file", size: 3 }],
    a: [{ name: "x.mkv", kind: "file", size: 1 }],
    b: null // never answers, like a connection whose SFTP channel stalled
  };
  const readDir = rel => (listings[rel] === null ? new Promise(() => {}) : Promise.resolve(listings[rel]));

  const { tree, errors } = await walkTree(readDir, { readTimeout: 50 });
  assert.deepEqual([...tree.keys()].sort(), ["a", "a/x.mkv", "b", "top.mkv"]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^b: no answer after/);
});

test("a root that never answers throws instead of hanging", async () => {
  await assert.rejects(walkTree(() => new Promise(() => {}), { readTimeout: 50 }), /no answer/);
});
