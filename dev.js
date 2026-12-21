// Development runner: restarts server.js when server code changes.
//
// `node --watch` watches individual files by inode, so editors that save by
// writing a new file and renaming it over the old one silently break it.
// Watching the directories instead survives that. Changes in public/ are
// handled by the server's live reload, so they don't restart the server.
import { spawn } from "node:child_process";
import { watch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const IGNORED = /^(node_modules|data|configs|public|test|\.git)(\/|$)/;
const WATCHED = /\.(js|mjs|json|txt)$|^\.env$/;

let child = null;
let restarting = false;
let timer = null;

function start() {
  child = spawn(process.execPath, ["--env-file-if-exists=.env", "server.js", "--dev"], { cwd: root, stdio: "inherit" });
  child.on("exit", (code, signal) => {
    child = null; // before start(), which sets the new one
    if (restarting) {
      restarting = false;
      start();
    } else if (signal !== "SIGTERM") {
      console.log(`[dev] server exited (${code ?? signal}); waiting for changes…`);
    }
  });
}

function restart(file) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    console.log(`[dev] ${file} changed, restarting…`);
    if (child) {
      restarting = true;
      child.kill("SIGTERM");
    } else {
      start();
    }
  }, 150);
}

watch(root, { recursive: true }, (event, file) => {
  if (!file || IGNORED.test(file) || !WATCHED.test(file)) return;
  if (file === "package-lock.json") return;
  restart(file);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    child?.kill("SIGTERM");
    process.exit(0);
  });
}

start();
