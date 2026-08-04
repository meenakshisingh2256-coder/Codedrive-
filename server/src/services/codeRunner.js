import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { mkdir, rm, writeFile } from "fs/promises";
import path from "path";

export const fileNames = {
  javascript: "main.js",
  typescript: "main.ts",
  python:     "main.py",
  java:       "Main.java",
  cpp:        "main.cpp",
  go:         "main.go",
  ruby:       "main.rb",
};

// Run the locally-installed tsc via `node <script>` rather than the `npx`/`tsc`
// shims — on Windows those are .cmd files, and spawning a .cmd with
// detached: true throws a synchronous EINVAL instead of a normal child error.
const TSC_BIN = path.join(process.cwd(), "node_modules", "typescript", "bin", "tsc");

const PYTHON_CMD = await detectPythonCommand();

async function detectPythonCommand() {
  for (const cmd of ["python3", "python"]) {
    try {
      const result = await runProcess(cmd, ["--version"], process.cwd());
      if (result.exitCode === 0) return cmd;
    } catch { }
  }
  return "python3";
}

function runProcess(command, args, cwd, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: "pipe" });
    let stdout = "", stderr = "", finished = false;

    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    }

    const timer = setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      finish({ stdout, stderr, exitCode: null, timedOut: true });
    }, timeoutMs);

    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (error) => {
      finish({ stdout, stderr: `Could not run '${command}': ${error.message}`, exitCode: null, timedOut: false });
    });
    child.on("close", (exitCode) => finish({ stdout, stderr, exitCode, timedOut: false }));
    child.unref();
  });
}


// ─── Entry point detection ────────────────────────────────────────────────────
// Finds the best entry file from the project, following conventions
// similar to how VS Code and Node.js resolve entry points.

const ENTRY_CONVENTIONS = {
  javascript: ["index.js", "main.js", "app.js", "server.js"],
  typescript: ["index.ts", "main.ts", "app.ts", "server.ts"],
  python:     ["main.py", "app.py", "index.py", "run.py"],
  java:       ["Main.java", "App.java", "Application.java"],
  cpp:        ["main.cpp", "Main.cpp"],
  go:         ["main.go"],
  ruby:       ["main.rb", "app.rb"],
};

function detectEntryFile(language, allFiles) {
  const candidates = ENTRY_CONVENTIONS[language] ?? [];
  const fileKeys   = Object.keys(allFiles);

  // Check root-level conventional names first
  for (const candidate of candidates) {
    if (fileKeys.includes(candidate)) return candidate;
  }

  // Check src/ folder (common in Java/JS projects)
  for (const candidate of candidates) {
    const srcPath = `src/${candidate}`;
    if (fileKeys.includes(srcPath)) return srcPath;
  }

  // Fall back to first file of matching extension
  const ext = { javascript: ".js", typescript: ".ts", python: ".py", java: ".java", cpp: ".cpp", go: ".go", ruby: ".rb" }[language];
  const match = fileKeys.find((f) => f.endsWith(ext ?? ""));
  if (match) return match;

  // Last resort
  return fileKeys[0] ?? fileNames[language];
}

export async function executeCode(language, code, allFiles = null, entryFile = null) {
  const runId   = randomUUID();
  const workDir = path.join(process.cwd(), "code-runs", runId);

  await mkdir(workDir, { recursive: true });

  try {
    if (allFiles && Object.keys(allFiles).length > 1) {
      for (const [filename, fileData] of Object.entries(allFiles)) {
        const content  = typeof fileData === "string" ? fileData : fileData.content ?? "";
        const filePath = path.join(workDir, filename);
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, content, "utf8");
      }
    } else {
      await writeFile(path.join(workDir, fileNames[language] ?? "main.js"), code, "utf8");
    }

    // Use provided entry, or auto-detect using conventions
    const entry = entryFile ?? (allFiles ? detectEntryFile(language, allFiles) : fileNames[language] ?? "main.js");

    switch (language) {
      case "javascript": return await runJavaScript(workDir, entry);
      case "typescript": return await runTypeScript(workDir, entry);
      case "python":     return await runPython(workDir, entry);
      case "java":       return await runJava(workDir, entry);
      case "cpp":        return await runCpp(workDir, entry);
      case "go":         return await runGo(workDir, entry);
      case "ruby":       return await runRuby(workDir, entry);
      default:           return errorResult(`Unsupported language: ${language}`);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function runJavaScript(workDir, entry) {
  return formatResult(await runProcess("node", [entry], workDir));
}

async function runTypeScript(workDir, entry) {
  const outFile = entry.replace(/\.ts$/, ".js");
  const compile = await runProcess(
    "node",
    [TSC_BIN, entry, "--outDir", ".", "--rootDir", ".", "--target", "es2020", "--module", "commonjs", "--skipLibCheck"],
    workDir,
    20000
  );
  if (compile.exitCode !== 0 || compile.timedOut) {
    return { output: "", compileError: (compile.stdout + compile.stderr) || "Compilation failed.", stderr: "", exitCode: compile.exitCode, timedOut: compile.timedOut };
  }
  return formatResult(await runProcess("node", [outFile], workDir));
}

async function runPython(workDir, entry) {
  return formatResult(await runProcess(PYTHON_CMD, [entry], workDir));
}

async function runJava(workDir, entry) {
  const compile = await runProcess("javac", [entry], workDir);
  if (compile.exitCode !== 0 || compile.timedOut) {
    return { output: "", compileError: compile.stderr || "Compilation failed.", stderr: "", exitCode: compile.exitCode, timedOut: compile.timedOut };
  }
  const className = path.basename(entry, ".java");
  return formatResult(await runProcess("java", ["-cp", workDir, className], workDir));
}

async function runCpp(workDir, entry) {
  const exe     = process.platform === "win32" ? "main.exe" : "main";
  const exePath = path.join(workDir, exe);
  const compile = await runProcess("g++", [entry, "-o", exePath], workDir);
  if (compile.exitCode !== 0 || compile.timedOut) {
    return { output: "", compileError: compile.stderr || "Compilation failed.", stderr: "", exitCode: compile.exitCode, timedOut: compile.timedOut };
  }
  return formatResult(await runProcess(exePath, [], workDir));
}

async function runGo(workDir, entry) {
  return formatResult(await runProcess("go", ["run", entry], workDir, 15000));
}

async function runRuby(workDir, entry) {
  return formatResult(await runProcess("ruby", [entry], workDir));
}

function formatResult(r) {
  return { output: r.stdout, compileError: "", stderr: r.stderr, exitCode: r.exitCode, timedOut: r.timedOut };
}

function errorResult(msg) {
  return { output: "", compileError: "", stderr: msg, exitCode: null, timedOut: false };
}