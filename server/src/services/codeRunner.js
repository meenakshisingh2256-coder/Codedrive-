 import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { mkdir, rm, writeFile } from "fs/promises";
import path from "path";

export const fileNames = {
  javascript: "main.js",
  python: "main.py",
  java: "Main.java",
  cpp: "main.cpp"
};

// Detect whether the system uses "python3" or "python" at startup.
// This runs once when the server starts so there is no per-request overhead.
const PYTHON_CMD = await detectPythonCommand();

async function detectPythonCommand() {
  for (const cmd of ["python3", "python"]) {
    try {
      const result = await runProcess(cmd, ["--version"], process.cwd());
      if (result.exitCode === 0) return cmd;
    } catch {
      // not found, try next
    }
  }
  return "python3"; // default — will surface a clear error if missing
}

/**
 * Low-level process runner.
 * Uses { detached: true } so we can kill the entire process group on timeout,
 * which is necessary for Java (JVM), Python subprocesses, etc.
 */
function runProcess(command, args, cwd, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      detached: true,   // puts child in its own process group
      stdio: "pipe"
    });

    let stdout = "";
    let stderr = "";
    let finished = false;

    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    }

    const timer = setTimeout(() => {
      try {
        // Kill the entire process group (negative pid = group)
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL"); // fallback if group kill fails
      }
      finish({
        stdout,
        stderr,
        exitCode: null,
        timedOut: true
      });
    }, timeoutMs);

    child.stdout.on("data", (data) => { stdout += data.toString(); });
    child.stderr.on("data", (data) => { stderr += data.toString(); });

    child.on("error", (error) => {
      finish({
        stdout,
        stderr: `Could not run '${command}'. Make sure it is installed and in PATH.\n${error.message}`,
        exitCode: null,
        timedOut: false
      });
    });

    child.on("close", (exitCode) => {
      finish({ stdout, stderr, exitCode, timedOut: false });
    });

    // Unref so the process group does not block Node from exiting
    child.unref();
  });
}

/**
 * Main entry point called by the /api/run route.
 * Returns a structured result the frontend can interpret.
 */
export async function executeCode(language, code) {
  const runId = randomUUID();
  const workDir = path.join(process.cwd(), "code-runs", runId);

  await mkdir(workDir, { recursive: true });
  await writeFile(path.join(workDir, fileNames[language]), code, "utf8");

  try {
    switch (language) {
      case "javascript":
        return await runJavaScript(workDir);

      case "python":
        return await runPython(workDir);

      case "java":
        return await runJava(workDir);

      case "cpp":
        return await runCpp(workDir);

      default:
        return errorResult(`Unsupported language: ${language}`);
    }
  } finally {
    // Always clean up the temp folder, even if execution threw
    await rm(workDir, { recursive: true, force: true });
  }
}

// ─── Language runners ────────────────────────────────────────────────────────

async function runJavaScript(workDir) {
  const result = await runProcess("node", [fileNames.javascript], workDir);
  return formatResult(result);
}

async function runPython(workDir) {
  const result = await runProcess(PYTHON_CMD, [fileNames.python], workDir);
  return formatResult(result);
}

async function runJava(workDir) {
  // Step 1 — compile
  const compile = await runProcess("javac", [fileNames.java], workDir);

  if (compile.exitCode !== 0 || compile.timedOut) {
    return {
      output: "",
      compileError: compile.stderr || "Compilation failed with no output.",
      stderr: "",
      exitCode: compile.exitCode,
      timedOut: compile.timedOut
    };
  }

  // Step 2 — run (use -cp so Java finds Main.class in workDir)
  const run = await runProcess("java", ["-cp", workDir, "Main"], workDir);
  return formatResult(run);
}

async function runCpp(workDir) {
  const executableName = process.platform === "win32" ? "main.exe" : "main";
  const executablePath = path.join(workDir, executableName);

  // Step 1 — compile
  const compile = await runProcess(
    "g++",
    [fileNames.cpp, "-o", executablePath],
    workDir
  );

  if (compile.exitCode !== 0 || compile.timedOut) {
    return {
      output: "",
      compileError: compile.stderr || "Compilation failed with no output.",
      stderr: "",
      exitCode: compile.exitCode,
      timedOut: compile.timedOut
    };
  }

  // Step 2 — run
  const run = await runProcess(executablePath, [], workDir);
  return formatResult(run);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Formats a successful (or runtime-failed) execution result.
 * compileError is always empty here — compile failures return early above.
 */
function formatResult(result) {
  return {
    output: result.stdout,
    compileError: "",
    stderr: result.stderr,
    exitCode: result.exitCode,
    timedOut: result.timedOut
  };
}

function errorResult(message) {
  return {
    output: "",
    compileError: "",
    stderr: message,
    exitCode: null,
    timedOut: false
  };
}
