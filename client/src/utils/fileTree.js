// ─── fileTree.js ─────────────────────────────────────────────────────────────
export function buildTree(flatFiles) {
  const root = {};

  for (const filePath of Object.keys(flatFiles)) {
    const parts = filePath.split("/");
    let current = root;

    for (let i = 0; i < parts.length; i++) {
      const part   = parts[i];
      const isFile = i === parts.length - 1;

      if (isFile) {
        current[part] = { __type: "file", __path: filePath };
      } else {
        if (!current[part]) current[part] = { __type: "folder" };
        current = current[part];
      }
    }
  }

  return objectToArray(root, "");
}

function objectToArray(node, parentPath) {
  const folders = [];
  const files   = [];

  for (const [name, value] of Object.entries(node)) {
    if (name.startsWith("__")) continue;
    const path = parentPath ? `${parentPath}/${name}` : name;

    if (value.__type === "file") {
      files.push({ name, type: "file", path });
    } else {
      folders.push({ name, type: "folder", path, children: objectToArray(value, path) });
    }
  }

  folders.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b)   => a.name.localeCompare(b.name));
  return [...folders, ...files];
}

const EXT_TO_LANG = {
  js: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript",
  py: "python", java: "java", cpp: "cpp", cc: "cpp", c: "c",
  cs: "csharp", html: "html", htm: "html", css: "css",
  json: "json", md: "markdown", sql: "sql", sh: "shell",
  rs: "rust", go: "go", php: "php", rb: "ruby", kt: "kotlin", swift: "swift",
};

export function langFromFilename(filename) {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return EXT_TO_LANG[ext] ?? "plaintext";
}

export function iconForFile(filename) {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  const icons = {
    js: "JS", jsx: "JSX", ts: "TS", tsx: "TSX",
    py: "PY", java: "JV", cpp: "C+", c: "C ",
    html: "HT", css: "CS", json: "{}",
    md: "MD", sh: "SH", rs: "RS", go: "GO",
  };
  return icons[ext] ?? "  ";
}