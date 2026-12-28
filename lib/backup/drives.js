// USB drives: finding, mounting and unmounting them, and the backup history kept on each.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fsp from "node:fs/promises";
import path from "node:path";
import { formatBytes } from "./engine.js";

const execFileP = promisify(execFile);

const BACKUP_LOG = "backup.log";

// A single path segment: no slashes, no traversal.
export function isSafeSegment(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\0")
  );
}

const isSafeDeviceName = name => typeof name === "string" && /^sd[a-z]+\d+$/.test(name);

export async function isMountpoint(dir) {
  try {
    await execFileP("mountpoint", ["-q", dir]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Docker Desktop only sees the Windows drives that were there when it started. For another one it mounts an
 * empty folder of its own disk, which findmnt shows as "/dev/sde[/mnt/host/d]"; the real one is "D:\\".
 */
export const isMissingWindowsDrive = source => /^\/dev\/.*\[(\/run\/desktop)?\/mnt\/host\/[a-z](\/.*)?\]$/.test(source);

/** Why a folder in the mount base is not a drive that can be used, or "". */
export async function driveProblem(dir) {
  const name = path.basename(dir);
  if (!(await isMountpoint(dir))) return `USB drive ${name} is not mounted`;
  if (isMissingWindowsDrive(await sourceOf(dir))) {
    return `Docker doesn't see the drive of ${name}: plug it in, quit Docker Desktop, run "wsl --shutdown" and start Docker Desktop again`;
  }
  return "";
}

// Disk usage for a mountpoint, via df. Returns null if unavailable.
export async function diskUsage(dir) {
  try {
    const { stdout } = await execFileP("df", ["-B1", "--output=size,used,avail", dir], {
      timeout: 5000,
      killSignal: "SIGKILL"
    });
    const line = stdout.trim().split("\n")[1] || "";
    const [size, used, avail] = line.trim().split(/\s+/).map(n => parseInt(n, 10));
    if ([size, used, avail].some(Number.isNaN)) return null;
    return { size, used, avail };
  } catch {
    return null;
  }
}

function parseUdevProps(text) {
  const props = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    props[line.slice(0, i)] = line.slice(i + 1);
  }
  return props;
}

async function udevProps(devPath) {
  // By its /sys path: in Docker the host's /dev nodes aren't visible, but /sys is.
  const { stdout } = await execFileP("udevadm", ["info", "--query=property", `--path=/sys/class/block/${path.basename(devPath)}`]);
  return parseUdevProps(stdout);
}

function isUsbDevice(props, tran) {
  return tran === "usb" || props.ID_BUS === "usb" || Boolean(props.ID_USB_DRIVER) || Boolean(props.ID_USB_TYPE);
}

function mountNameFromFs({ label, uuid, device }) {
  let name = (label || "").trim();
  if (!name) name = uuid ? `usb-${uuid}` : `usb-${device}`;
  return name.replace(/[ /]/g, "_");
}

function flattenLsblk(devices, parentTran = null, out = []) {
  for (const d of devices || []) {
    const tran = d.tran || parentTran;
    out.push({ ...d, tran });
    if (d.children?.length) flattenLsblk(d.children, tran, out);
  }
  return out;
}

async function sourceOf(dir) {
  try {
    const { stdout } = await execFileP("findmnt", ["-n", "-o", "SOURCE", "--target", dir]);
    return stdout.trim();
  } catch {
    return "";
  }
}

/** The type of the filesystem a folder is on; "" where findmnt doesn't exist (not on Linux). */
export async function fsTypeOf(dir) {
  if (process.platform !== "linux") return "";
  const { stdout } = await execFileP("findmnt", ["-n", "-o", "FSTYPE", "--target", dir]);
  return stdout.trim();
}

function execErrorMessage(err) {
  const stderr = (err.stderr || "").toString().trim();
  const stdout = (err.stdout || "").toString().trim();
  return stderr || stdout || err.message;
}

function systemctlHelperError(detail, kind) {
  if (/not found|not loaded/i.test(detail)) {
    return `${kind} helper is not installed. Run sudo auto_usb/set-up.sh.`;
  }
  if (/interactive authentication|access denied|not authorized|permission denied/i.test(detail)) {
    return `Cannot start the USB ${kind} service. Run sudo auto_usb/set-up.sh to install the polkit rule.`;
  }
  return null;
}

async function startSystemUnit(template, instance, kind) {
  const { stdout } = await execFileP("systemd-escape", ["--template", template, instance]);
  const unit = stdout.trim();
  try {
    await execFileP("systemctl", [kind === "mount" ? "restart" : "start", unit]);
  } catch (err) {
    const detail = execErrorMessage(err);
    throw new Error(systemctlHelperError(detail, kind) || detail);
  }
}

export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseBackupLog(text) {
  const byFolder = new Map();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj.folder === "string") byFolder.set(obj.folder, obj);
    } catch {
      // a bad line shouldn't block the rest of the log
    }
  }
  return byFolder;
}

/** The last backup of each folder on a drive: folder → entry. */
export async function readBackupLog(base) {
  try {
    return parseBackupLog(await fsp.readFile(path.join(base, BACKUP_LOG), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return new Map();
    throw err;
  }
}

export async function writeFolderLog(base, entry) {
  const logPath = path.join(base, BACKUP_LOG);
  const byFolder = await readBackupLog(base);
  byFolder.set(entry.folder, {
    timestamp: new Date().toISOString(),
    folder: entry.folder,
    files_copied: entry.files_copied,
    files_after: entry.files_after,
    folder_size: entry.folder_size,
    folder_size_str: formatBytes(entry.folder_size)
  });
  const body = [...byFolder.values()].map(row => JSON.stringify(row)).join("\n") + "\n";
  const tmp = `${logPath}.tmp`;
  await fsp.writeFile(tmp, body, "utf8");
  await fsp.rename(tmp, logPath);
}

/** The USB drives of this computer: those mounted under `mountBase`, and those that could be. */
export function createDrives({ sourceBase: SOURCE_BASE, mountBase: MOUNT_BASE }) {
  async function listDrives() {
    const sourcePath = path.resolve(SOURCE_BASE);
    const sourceDev = await sourceOf(SOURCE_BASE);
    const listed = [];
    const seenDev = new Set();

    const entries = await fsp.readdir(MOUNT_BASE, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(MOUNT_BASE, e.name);
      if (path.resolve(full) === sourcePath) continue;
      if (await driveProblem(full)) continue;
      const device = (await sourceOf(full)).replace(/^\/dev\//, "");
      const usage = await diskUsage(full);
      listed.push({
        name: e.name,
        path: full,
        mounted: true,
        usage,
        device: isSafeDeviceName(device) ? device : null,
        size: usage?.size ?? null
      });
      if (device) seenDev.add(device);
    }

    const { stdout } = await execFileP("lsblk", ["-J", "-b", "-o", "NAME,PATH,TYPE,FSTYPE,LABEL,UUID,MOUNTPOINT,TRAN,SIZE,PKNAME"]);
    for (const d of flattenLsblk(JSON.parse(stdout).blockdevices || [])) {
      if (!isSafeDeviceName(d.name) || seenDev.has(d.name)) continue;
      if (sourceDev && d.path && path.resolve(d.path) === path.resolve(sourceDev)) continue;

      let props;
      try {
        props = await udevProps(d.path || `/dev/${d.name}`);
      } catch {
        continue;
      }
      if (!isUsbDevice(props, d.tran)) continue;
      if (props.ID_FS_USAGE && props.ID_FS_USAGE !== "filesystem") continue;
      if (!props.ID_FS_TYPE && !d.fstype) continue;
      if (d.mountpoint) continue;

      const name = mountNameFromFs({
        label: props.ID_FS_LABEL || d.label,
        uuid: props.ID_FS_UUID || d.uuid,
        device: d.name
      });
      if (!isSafeSegment(name)) continue;
      listed.push({ name, path: null, mounted: false, usage: null, device: d.name, size: Number.isFinite(d.size) ? d.size : null });
    }

    listed.sort((a, b) => (a.mounted !== b.mounted ? (a.mounted ? -1 : 1) : a.name.localeCompare(b.name)));
    return listed;
  }

  async function mountDevice(device) {
    if (!isSafeDeviceName(device)) throw httpError(400, "Invalid device name");
    const src = `/dev/${device}`;
    const sourceDev = await sourceOf(SOURCE_BASE);
    if (sourceDev && path.resolve(sourceDev) === path.resolve(src)) throw httpError(400, "Cannot mount the source");
    let props;
    try {
      props = await udevProps(src);
    } catch {
      throw httpError(404, `${src} was not found`);
    }
    if (!isUsbDevice(props, null)) throw httpError(400, "Not a USB drive");
    if (!props.ID_FS_TYPE) throw httpError(400, "No filesystem on this partition");

    await startSystemUnit("usb-mount@.service", device, "mount");
    try {
      await execFileP("findmnt", ["--source", src]);
    } catch {
      throw new Error(`Mount of ${device} did not complete`);
    }
  }

  async function unmountPath(dir) {
    const name = path.basename(dir);
    await startSystemUnit("usb-unmount@.service", name, "unmount");
    if (await isMountpoint(dir)) throw new Error(`Unmount of ${name} did not complete`);
  }

  return { list: listDrives, mount: mountDevice, unmount: unmountPath };
}
