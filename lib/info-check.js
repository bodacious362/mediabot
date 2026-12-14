// Re-Analyse's check of an info.yaml: can every line be read, and do its values make sense?
import fs from "node:fs/promises";
import path from "node:path";
import { INFO_FILE, formatInfoYaml, mergeInfo, parseInfoDoc, updateInfoYaml } from "./info-yaml.js";
import { parseKidFriendly } from "./kids.js";
import { SUBTITLE_PRIORITIES } from "./subtitles/priority.js";

const SECTIONS = ["matching", "the_movie_db", "file", "subtitles", "lowest_quality", "original_file"];
const SHOWN = 3; // lines that can't be read

const isSection = value => value != null && typeof value === "object" && !Array.isArray(value);
const word = value => String(value ?? "").trim().toLowerCase();
const shown = value => `“${String(value).slice(0, 60)}”`;

/** What keeps a file from being written again without losing something: [] when nothing does. */
function unsafe({ data, unread }) {
  const out = unread.slice(0, SHOWN).map(({ line, text, repeated }) =>
    `info.yaml line ${line} ${repeated ? "repeats a key" : "can't be understood"}: ${shown(text.trim())}`);
  if (unread.length > SHOWN) out.push(`…and ${unread.length - SHOWN} more lines of info.yaml`);
  for (const key of SECTIONS) if (data[key] != null && !isSection(data[key])) out.push(`info.yaml: ${key} should be a section, but is ${shown(data[key])}`);
  return out;
}

/** Values that make no sense. */
function wrongValues(data) {
  const out = [];
  const oneOf = (name, value, allowed) => {
    if (value != null && !allowed.includes(word(value))) out.push(`info.yaml: ${name} is ${shown(value)}, not ${allowed.join(", ").replace(/, ([^,]*)$/, " or $1")}`);
  };
  oneOf("type", data.type, ["movie", "tv"]);
  oneOf("matching status", data.matching?.status, ["complete", "suggested", "not_started"]);
  oneOf("matching method", data.matching?.method, ["auto", "manual"]);
  oneOf("subtitle_priority", data.subtitle_priority, SUBTITLE_PRIORITIES);
  if (data.kid_friendly != null && !parseKidFriendly(data.kid_friendly)) out.push("info.yaml: kid_friendly should have a value of true or false");
  if (data.year != null && !Number.isInteger(Number(data.year))) out.push(`info.yaml: year is ${shown(data.year)}, not a number`);
  const id = data.the_movie_db?.id;
  if (id != null && !(Number.isInteger(Number(id)) && Number(id) > 0)) out.push(`info.yaml: the TheMovieDB id is ${shown(id)}, not a number`);
  else if (id == null && ["complete", "suggested"].includes(word(data.matching?.status))) out.push("info.yaml says it is matched, but has no TheMovieDB id");
  else if (id != null && !data.name) out.push("info.yaml has no name");
  return out;
}

/**
 * Check a folder's info.yaml: { exists, writable, problems }. writable: it can be changed
 * without losing anything that is in it; problems: what someone should look at.
 */
export async function checkInfoYaml(folderPath) {
  let text;
  try {
    text = await fs.readFile(path.join(folderPath, INFO_FILE), "utf8");
  } catch (error) {
    // ENOTDIR: a video file directly in the library, with no folder of its own.
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return { exists: false, writable: true, problems: [] };
    return { exists: true, writable: false, problems: [`Can't read info.yaml: ${error.message}`] };
  }
  const doc = parseInfoDoc(text);
  const blocking = unsafe(doc);
  return { exists: true, writable: !blocking.length, problems: [...blocking, ...wrongValues(doc.data)] };
}

/** Write an info.yaml again when its layout isn't the usual one (order, missing keys); whether it was. Only for a writable one. */
export async function tidyInfoYaml(folderPath) {
  const text = await fs.readFile(path.join(folderPath, INFO_FILE), "utf8");
  const { data, comments } = parseInfoDoc(text);
  if (formatInfoYaml(mergeInfo(data, {}), comments) === text) return false;
  await updateInfoYaml(folderPath, {}, { careful: true });
  return true;
}
