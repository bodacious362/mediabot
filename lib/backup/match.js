// Exclude patterns, as in supercopy. Paths are relative to the job's root and use "/".
//   - Without "/": the name of a file or folder at any depth: "*.tmp", "@eaDir".
//   - With "/": the whole path, from the root: "logs/*.gz", "/cache".
//   - "*" stays within one path segment, "**" crosses them, "?" is one character, "[abc]"/"[!abc]" a class.
//   - A trailing "/" matches folders only: "build/".
// Excluding a folder skips everything in it.

const escape = text => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const rest = glob.slice(i);
    if (rest.startsWith("**/")) {
      out += "(?:.*/)?";
      i += 2;
    } else if (rest === "/**") {
      out += "(?:/.*)?";
      i += 2;
    } else if (rest.startsWith("**")) {
      out += ".*";
      i += 1;
    } else if (glob[i] === "*") {
      out += "[^/]*";
    } else if (glob[i] === "?") {
      out += "[^/]";
    } else if (glob[i] === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end < 0) throw new Error("unclosed '['");
      const inner = glob.slice(i + 1, end);
      const negated = /^[!^]/.test(inner);
      out += `[${negated ? "^" : ""}${(negated ? inner.slice(1) : inner).replace(/[\\[]/g, "\\$&")}]`;
      i = end;
    } else {
      const char = String.fromCodePoint(glob.codePointAt(i));
      out += escape(char);
      i += char.length - 1;
    }
  }
  return new RegExp(`^${out}$`, "su");
}

/** Compile patterns to a function (rel, isDir) => is it excluded? Throws on a bad pattern. */
export function excluder(patterns = []) {
  const rules = [];
  for (const original of patterns) {
    let pattern = original.trim();
    if (!pattern) continue;
    const dirOnly = pattern.endsWith("/");
    if (dirOnly) pattern = pattern.replace(/\/+$/, "");
    const nameOnly = !pattern.includes("/");
    try {
      rules.push({ dirOnly, nameOnly, regex: globToRegExp(pattern.replace(/^\//, "")) });
    } catch (error) {
      throw new Error(`exclude pattern "${original}": ${error.message}`);
    }
  }
  return (rel, isDir) => {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    return rules.some(rule => (!rule.dirOnly || isDir) && rule.regex.test(rule.nameOnly ? name : rel));
  };
}
