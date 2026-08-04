import React, { useEffect, useRef, useState, useCallback } from "react";
import Editor from "@monaco-editor/react";
import * as Y from "yjs";
import { socket } from "../socket.js";
import FileExplorer from "./FileExplorer.jsx";
import { langFromFilename } from "../utils/fileTree.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function parseRunResult(result) {
  const lines = [];
  if (result.timedOut) {
    lines.push({ text: "⏱ Execution timed out after 5 seconds.", type: "meta" });
    if (result.output) {
      lines.push({ text: "── Output before timeout ──", type: "meta" });
      result.output.split("\n").forEach((l) => lines.push({ text: l, type: "output" }));
    }
    return lines;
  }
  if (result.compileError) {
    lines.push({ text: "✖ Compilation failed", type: "compile-error" });
    result.compileError.split("\n").forEach((l) => lines.push({ text: l, type: "compile-error" }));
    return lines;
  }
  if (result.output) result.output.split("\n").forEach((l) => lines.push({ text: l, type: "output" }));
  if (result.stderr) {
    lines.push({ text: "── stderr ──", type: "meta" });
    result.stderr.split("\n").forEach((l) => lines.push({ text: l, type: "stderr" }));
  }
  if (!result.output && !result.stderr) lines.push({ text: "✓ Program finished with no output.", type: "meta" });
  if (result.exitCode !== null && result.exitCode !== 0)
    lines.push({ text: `── exited with code ${result.exitCode} ──`, type: "meta" });
  return lines;
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function Toast({ toasts }) {
  return (
    <div className="toast-container">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.type}`}>{t.message}</div>
      ))}
    </div>
  );
}

// ─── Project Type Detection ───────────────────────────────────────────────────
function detectProjectType(files) {
  const keys = Object.keys(files);
  const pkgKey = keys.find((k) => k === "package.json" || k.endsWith("/package.json"));
  if (pkgKey) {
    try {
      const pkg = JSON.parse(files[pkgKey]?.content ?? "{}");
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      const hasFrontend = deps.react || deps.vue || deps.svelte || deps["@angular/core"];
      const hasBackend  = deps.express || deps.fastify || deps.koa || deps.hapi;
      if (hasFrontend && hasBackend) return "fullstack";
      if (hasFrontend) return "frontend";
      if (hasBackend)  return "backend";
    } catch {}
  }
  if (keys.some((k) => k.endsWith(".html"))) return "frontend";
  return "scripts";
}

function getSandpackTemplate(files) {
  const keys = Object.keys(files);
  const pkgKey = keys.find((k) => k === "package.json" || k.endsWith("/package.json"));
  if (!pkgKey) return "static";
  try {
    const pkg  = JSON.parse(files[pkgKey]?.content ?? "{}");
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.react)            return "react";
    if (deps.vue)              return "vue";
    if (deps.svelte)           return "svelte";
    if (deps["@angular/core"]) return "angular";
  } catch {}
  return "vanilla";
}

function isBrowserProject(type) {
  return type === "frontend";
}

// ─── RoomScreen ───────────────────────────────────────────────────────────────
export default function RoomScreen({ roomData, setRoomData, onLeave }) {
  const { roomId, userName, isHost } = roomData;

  // ── Files ───────────────────────────────────────────────────────────────────
  const initialFiles = roomData.files ?? { "main.js": { content: "", language: "javascript" } };
  const [files, setFiles]           = useState(initialFiles);
  const [activeFile, setActiveFile] = useState(Object.keys(initialFiles)[0] ?? "main.js");
  const currentLanguage             = files[activeFile]?.language ?? langFromFilename(activeFile);

  // ── Users ───────────────────────────────────────────────────────────────────
  const [users, setUsers]               = useState(roomData.users || {});
  const [userPresence, setUserPresence] = useState({});

  // ── Yjs ─────────────────────────────────────────────────────────────────────
  const yjsDocs        = useRef({});
  const editorRef      = useRef(null);
  const monacoRef      = useRef(null);
  const applyingRemote = useRef(false);

  // ── Line locks ──────────────────────────────────────────────────────────────
  const [lineLocks, setLineLocks] = useState({});
  const currentLine               = useRef(null);
  const decorationsRef            = useRef([]);

  // ── Room state ──────────────────────────────────────────────────────────────
  const [pendingRequests, setPendingRequests] = useState([]);
  const [deleteRequests, setDeleteRequests]   = useState([]);

  // ── Chat ────────────────────────────────────────────────────────────────────
  const [messages, setMessages]     = useState([]);
  const [chatText, setChatText]     = useState("");
  const [typingUsers, setTypingUsers] = useState([]); // typing indicators
  const messagesEndRef              = useRef(null);
  const typingTimerRef              = useRef(null);

  // ── Output / Execution ──────────────────────────────────────────────────────
  const [outputLines, setOutputLines]   = useState(null);
  const [consoleLines, setConsoleLines] = useState([]); // browser console output
  const [isRunning, setIsRunning]       = useState(false);
  const [aiRunning, setAiRunning]       = useState(false);
  const [bottomTab, setBottomTab]       = useState("terminal"); // "terminal" | "console"
  const [bottomOpen, setBottomOpen]     = useState(false);
  const [runByUser, setRunByUser]       = useState(null); // who ran last

  // ── Preview ─────────────────────────────────────────────────────────────────
  const [previewVisible, setPreviewVisible]   = useState(false);
  const [previewSrcDoc, setPreviewSrcDoc]     = useState("");
  const [sandpackActive, setSandpackActive]   = useState(false);
  const [projectType, setProjectType]         = useState(null);
  const [showTypeModal, setShowTypeModal]     = useState(false);
  const previewIframeRef                      = useRef(null);

  // ── Resizable preview ───────────────────────────────────────────────────────
  const [previewWidth, setPreviewWidth] = useState(380);
  const isDragging                      = useRef(false);
  const dragStartX                      = useRef(0);
  const dragStartW                      = useRef(0);

  // ── History ─────────────────────────────────────────────────────────────────
  const [snapshots, setSnapshots]             = useState(roomData.snapshots || []);
  const [previewFiles, setPreviewFiles]       = useState(null);
  const [previewVersion, setPreviewVersion]   = useState(null);
  const [previewLoading, setPreviewLoading]   = useState(false);
  const [previewActiveFile, setPreviewActiveFile] = useState(null);
  const [restoreConfirm, setRestoreConfirm]   = useState(null);

  // ── ZIP ─────────────────────────────────────────────────────────────────────
  const [zipUploading, setZipUploading]       = useState(false);
  const [zipConflictData, setZipConflictData] = useState(null);
  const zipInputRef                           = useRef(null);
  // Synchronous guard against re-entrant uploads — state updates from
  // setZipUploading are async, so a ref (which mutates immediately) is what
  // actually stops a second invocation that lands before the first re-render.
  const zipUploadInFlight                     = useRef(false);

  // ── Panels ──────────────────────────────────────────────────────────────────
  const [rightTab, setRightTab] = useState(null);

  // ── Toasts ──────────────────────────────────────────────────────────────────
  const [toasts, setToasts] = useState([]);

  function showToast(message, type = "info") {
    const id = Date.now() + Math.random();
    setToasts((p) => [...p, { id, message, type }]);
    setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 3500);
  }

  // ─── Resize drag handlers ──────────────────────────────────────────────────
  function onDragStart(e) {
    isDragging.current  = true;
    dragStartX.current  = e.clientX;
    dragStartW.current  = previewWidth;
    document.addEventListener("mousemove", onDragMove);
    document.addEventListener("mouseup",   onDragEnd);
    e.preventDefault();
  }

  function onDragMove(e) {
    if (!isDragging.current) return;
    const delta = dragStartX.current - e.clientX;
    const newW  = Math.max(200, Math.min(800, dragStartW.current + delta));
    setPreviewWidth(newW);
  }

  function onDragEnd() {
    isDragging.current = false;
    document.removeEventListener("mousemove", onDragMove);
    document.removeEventListener("mouseup",   onDragEnd);
  }

  // ─── iframe console capture ────────────────────────────────────────────────
  useEffect(() => {
    function handleIframeMessage(e) {
      if (!e.data?.type) return;
      const { type, msg, line } = e.data;
      if (type === "log") {
        setConsoleLines((p) => [...p, { text: msg, type: "output" }]);
      } else if (type === "error") {
        setConsoleLines((p) => [...p, { text: `❌ ${msg}${line ? ` (line ${line})` : ""}`, type: "stderr" }]);
      } else if (type === "warn") {
        setConsoleLines((p) => [...p, { text: `⚠️ ${msg}`, type: "compile-error" }]);
      }
    }
    window.addEventListener("message", handleIframeMessage);
    return () => window.removeEventListener("message", handleIframeMessage);
  }, []);

  // ─── Yjs helpers ───────────────────────────────────────────────────────────
  function getOrCreateDoc(filename) {
    if (yjsDocs.current[filename]) return yjsDocs.current[filename];
    const doc   = new Y.Doc();
    const yText = doc.getText("content");
    const saved = files[filename]?.content ?? "";
    if (saved) yText.insert(0, saved);

    doc.on("update", (update, origin) => {
      if (origin === "remote") return;
      const encoded = btoa(String.fromCharCode(...update));
      socket.emit("yjs:update", { roomId, filename, update: encoded });
      setFiles((prev) => ({ ...prev, [filename]: { ...prev[filename], content: yText.toString() } }));
      socket.emit("file:update", { roomId, filename, content: yText.toString() });
    });

    yjsDocs.current[filename] = doc;
    socket.emit("yjs:request_state", { roomId, filename });
    return doc;
  }

  function bindEditorToDoc(filename) {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    const doc   = getOrCreateDoc(filename);
    const yText = doc.getText("content");

    applyingRemote.current = true;
    editor.setValue(yText.toString());
    applyingRemote.current = false;

    const observer = () => {
      if (applyingRemote.current) return;
      const newVal = yText.toString();
      if (editor.getValue() !== newVal) {
        applyingRemote.current = true;
        const pos = editor.getPosition();
        editor.setValue(newVal);
        if (pos) editor.setPosition(pos);
        applyingRemote.current = false;
      }
    };
    yText.observe(observer);
    doc._monacoObserver = observer;
    doc._monacoYText    = yText;

    doc._monacoDispose = editor.onDidChangeModelContent(() => {
      if (applyingRemote.current) return;
      const currentVal = editor.getValue();
      if (currentVal === yText.toString()) return;
      doc.transact(() => { yText.delete(0, yText.length); yText.insert(0, currentVal); }, "local");
    });
  }

  // ─── Socket events ─────────────────────────────────────────────────────────
  useEffect(() => {
    socket.on("yjs:update", ({ filename, update }) => {
      const doc = yjsDocs.current[filename];
      if (!doc) return;
      const bytes = Uint8Array.from(atob(update), (c) => c.charCodeAt(0));
      applyingRemote.current = true;
      Y.applyUpdate(doc, bytes, "remote");
      applyingRemote.current = false;
    });

    socket.on("yjs:send_state", ({ filename, requesterId }) => {
      const doc = yjsDocs.current[filename];
      if (!doc) return;
      const state   = Y.encodeStateAsUpdate(doc);
      const encoded = btoa(String.fromCharCode(...state));
      socket.emit("yjs:state", { roomId, filename, state: encoded, requesterId });
    });

    socket.on("yjs:state", ({ filename, state }) => {
      const doc = yjsDocs.current[filename];
      if (!doc) return;
      const bytes = Uint8Array.from(atob(state), (c) => c.charCodeAt(0));
      applyingRemote.current = true;
      Y.applyUpdate(doc, bytes, "remote");
      applyingRemote.current = false;
      if (filename === activeFile && editorRef.current) {
        editorRef.current.setValue(doc.getText("content").toString());
      }
    });

    socket.on("file:created", ({ filename, language }) => {
      setFiles((prev) => ({ ...prev, [filename]: { content: "", language } }));
      showToast(`New file: ${filename}`, "info");
    });

    socket.on("file:deleted", ({ filename }) => {
      if (yjsDocs.current[filename]) {
        yjsDocs.current[filename]._monacoDispose?.dispose();
        yjsDocs.current[filename]._monacoYText?.unobserve(yjsDocs.current[filename]._monacoObserver);
        yjsDocs.current[filename].destroy();
        delete yjsDocs.current[filename];
      }
      setFiles((prev) => { const n = { ...prev }; delete n[filename]; return n; });
      setActiveFile((curr) => {
        if (curr === filename) {
          const rem = Object.keys(files).filter((f) => f !== filename);
          return rem[0] ?? "main.js";
        }
        return curr;
      });
      showToast(`File deleted: ${filename}`, "warning");
    });

    socket.on("file:renamed", ({ oldName, newName }) => {
      setFiles((prev) => { const n = { ...prev }; n[newName] = n[oldName]; delete n[oldName]; return n; });
      setActiveFile((curr) => curr === oldName ? newName : curr);
    });

    socket.on("file:delete_requested", ({ filename, requestedBy, socketId }) => {
      setDeleteRequests((p) => {
        if (p.find((r) => r.filename === filename)) return p;
        return [...p, { filename, requestedBy, socketId }];
      });
    });

    socket.on("file:delete_denied", ({ message }) => showToast(message, "warning"));

    socket.on("zip:loaded", ({ files: newFiles, loadedBy, fileCount }) => {
      applyUploadedFiles(newFiles);
      showToast(`${loadedBy} loaded a project (${fileCount} files)`, "success");
    });

    socket.on("room:users_updated", ({ users: u }) => setUsers(u));

    socket.on("room:host_changed", ({ newHostSocketId, message }) => {
      if (message) showToast(message, "info");
      if (newHostSocketId === socket.id) setRoomData((p) => ({ ...p, isHost: true }));
    });

    socket.on("room:join_request", ({ socketId, name }) => {
      setPendingRequests((p) => [...p, { socketId, name }]);
      showToast(`${name} wants to join`, "info");
    });

    socket.on("user:active_file", ({ socketId, filename }) => {
      setUserPresence((p) => ({ ...p, [socketId]: filename }));
    });

    socket.on("line:locked", ({ filename, lineNumber, socketId, userName: lu, color }) => {
      setLineLocks((p) => ({ ...p, [`${filename}::${lineNumber}`]: { socketId, userName: lu, color, filename, lineNumber } }));
    });
    socket.on("line:released", ({ filename, lineNumber }) => {
      setLineLocks((p) => { const n = { ...p }; delete n[`${filename}::${lineNumber}`]; return n; });
    });

    // Chat with typing indicators
    socket.on("chat:message", (msg) => {
      setMessages((p) => [...p, msg]);
      setTypingUsers((p) => p.filter((u) => u.socketId !== msg.socketId));
    });
    socket.on("chat:typing", ({ socketId, userName: typingName }) => {
      setTypingUsers((p) => {
        if (p.find((u) => u.socketId === socketId)) return p;
        return [...p, { socketId, userName: typingName }];
      });
    });
    socket.on("chat:stopped_typing", ({ socketId }) => {
      setTypingUsers((p) => p.filter((u) => u.socketId !== socketId));
    });

    // Run triggered by another user
    socket.on("room:run_triggered", ({ triggeredBy }) => {
      setRunByUser(triggeredBy);
    });

    socket.on("history:updated", ({ snapshots: s }) => { setSnapshots(s); showToast("Version saved ✓", "success"); });
    socket.on("history:snapshot_files", ({ files: f, version }) => {
      setPreviewFiles(f); setPreviewVersion(version);
      setPreviewActiveFile(Object.keys(f)[0] ?? null); setPreviewLoading(false);
    });

    const hb = setInterval(() => socket.emit("heartbeat", { roomId }), 3000);

    return () => {
      ["yjs:update","yjs:send_state","yjs:state","file:created","file:deleted",
       "file:renamed","file:delete_requested","file:delete_denied","zip:loaded",
       "room:users_updated","room:host_changed","room:join_request","user:active_file",
       "line:locked","line:released","chat:message","chat:typing","chat:stopped_typing",
       "room:run_triggered","history:updated","history:snapshot_files"].forEach((e) => socket.off(e));
      clearInterval(hb);
      Object.values(yjsDocs.current).forEach((doc) => { doc._monacoDispose?.dispose(); doc.destroy(); });
    };
  }, [roomId]);

  useEffect(() => { messagesEndRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages]);

  // ─── Monaco decorations ────────────────────────────────────────────────────
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;

    const relevantLocks = Object.entries(lineLocks)
      .filter(([key]) => key.startsWith(activeFile + "::"))
      .map(([, lock]) => lock);

    const newDecs = relevantLocks.map((lock) => ({
      range: new monaco.Range(Number(lock.lineNumber), 1, Number(lock.lineNumber), 1),
      options: {
        isWholeLine: true, className: "line-lock-decoration",
        overviewRuler: { color: lock.color, position: monaco.editor.OverviewRulerLane.Left },
        hoverMessage: { value: `**${lock.userName}** is on this line` },
      },
    }));

    const styleId = "lock-styles";
    let styleEl = document.getElementById(styleId);
    if (!styleEl) { styleEl = document.createElement("style"); styleEl.id = styleId; document.head.appendChild(styleEl); }
    styleEl.textContent = relevantLocks.map((lock) =>
      `.monaco-editor .line-lock-decoration { background: ${lock.color}18 !important; border-left: 2px solid ${lock.color} !important; }`
    ).join("\n");

    decorationsRef.current = editor.deltaDecorations(decorationsRef.current, newDecs);
  }, [lineLocks, activeFile]);

  // ─── Monaco mount ──────────────────────────────────────────────────────────
  function handleEditorDidMount(editor, monaco) {
    editorRef.current = editor;
    monacoRef.current = monaco;
    bindEditorToDoc(activeFile);

    editor.onDidChangeCursorPosition((e) => {
      const newLine = e.position.lineNumber;
      if (newLine === currentLine.current) return;
      if (currentLine.current !== null)
        socket.emit("line:release", { roomId, filename: activeFile, lineNumber: currentLine.current });
      currentLine.current = newLine;
      socket.emit("line:lock", { roomId, filename: activeFile, lineNumber: newLine });
    });
  }

  const prevActiveFile = useRef(activeFile);
  useEffect(() => {
    if (prevActiveFile.current !== activeFile) {
      if (currentLine.current !== null) {
        socket.emit("line:release", { roomId, filename: prevActiveFile.current, lineNumber: currentLine.current });
        currentLine.current = null;
      }
      const prevDoc = yjsDocs.current[prevActiveFile.current];
      if (prevDoc) {
        prevDoc._monacoDispose?.dispose();
        prevDoc._monacoYText?.unobserve(prevDoc._monacoObserver);
      }
      prevActiveFile.current = activeFile;
      if (editorRef.current && monacoRef.current) bindEditorToDoc(activeFile);
      socket.emit("user:active_file", { roomId, filename: activeFile });
      if (editorRef.current) decorationsRef.current = editorRef.current.deltaDecorations(decorationsRef.current, []);
    }
  }, [activeFile]);

  // ─── Execution ─────────────────────────────────────────────────────────────
  function runCode() {
    if (!projectType) {
      const detected = detectProjectType(files);
      setProjectType(detected);
      setShowTypeModal(true);
      return;
    }
    executeByType(projectType);
  }

  function executeByType(type) {
    setShowTypeModal(false);
    socket.emit("room:run_triggered", { roomId, triggeredBy: userName });
    setRunByUser(userName);
    if (type === "frontend") return runFrontend();
    if (type === "fullstack") return runAISimulation();
    return runBackend();
  }

  function runFrontend() {
    const template = getSandpackTemplate(files);
    setBottomOpen(true);
    setConsoleLines([]);
    setPreviewVisible(true);
    setBottomTab("console");

    // If package.json says it's a framework project → always use Sandpack
    if (template === "react" || template === "vue" || template === "svelte" || template === "angular") {
      setSandpackActive(true);
    } else {
      // Plain HTML/CSS/JS → iframe with console capture
      setSandpackActive(false);
      buildPreview();
    }
  }

  async function runBackend() {
    setIsRunning(true);
    setBottomOpen(true);
    setBottomTab("terminal");
    setPreviewVisible(false);
    setSandpackActive(false);
    setOutputLines([{ text: "Running…", type: "meta" }]);

    const code = files[activeFile]?.content ?? "";
    try {
      const res = await fetch("http://localhost:4000/api/run", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: currentLanguage, code, allFiles: files, entryFile: activeFile }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setOutputLines([{ text: "❌ " + (err.error ?? `Server error: ${res.status}`), type: "stderr" }]);
        return;
      }
      const result = parseRunResult(await res.json());
      setOutputLines(result);
    } catch {
      setOutputLines([{ text: "❌ Could not reach the backend server.", type: "stderr" }]);
    } finally {
      setIsRunning(false);
    }
  }

  async function runAISimulation() {
    setPreviewVisible(false);
    setSandpackActive(false);
    setBottomOpen(true);
    setBottomTab("terminal");
    setAiRunning(true);
    setOutputLines([{ text: "🤖 AI is analyzing your full-stack project…", type: "meta" }]);
    try {
      const res = await fetch("http://localhost:4000/api/ai-simulate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files }),
      });
      const data = await res.json();
      if (!res.ok) { setOutputLines([{ text: "❌ " + (data.error ?? "AI simulation failed."), type: "stderr" }]); return; }
      const lines = (data.output ?? "").split("\n").map((line) => ({
        text: line,
        type: line.startsWith("❌") ? "stderr" : line.startsWith("⚠️") ? "compile-error" : "output",
      }));
      setOutputLines(lines);
    } catch {
      setOutputLines([{ text: "❌ Could not reach server.", type: "stderr" }]);
    } finally {
      setAiRunning(false);
    }
  }

  function buildPreview() {
    const htmlFile = Object.keys(files).find((f) => f === "index.html")
      ?? Object.keys(files).find((f) => f.endsWith(".html"));
    if (!htmlFile) {
      setPreviewSrcDoc("<p style='font-family:sans-serif;padding:20px;color:#888'>No HTML file found.</p>");
      return;
    }

    let html = files[htmlFile]?.content ?? "";

    // Inject console capture script
    const captureScript = `<script>
window.onerror = function(msg, src, line) {
  window.parent.postMessage({ type: 'error', msg: msg, line: line }, '*');
};
const _origLog  = console.log;
const _origWarn = console.warn;
const _origErr  = console.error;
console.log   = function(...a) { window.parent.postMessage({ type: 'log',   msg: a.join(' ') }, '*'); _origLog(...a); };
console.warn  = function(...a) { window.parent.postMessage({ type: 'warn',  msg: a.join(' ') }, '*'); _origWarn(...a); };
console.error = function(...a) { window.parent.postMessage({ type: 'error', msg: a.join(' ') }, '*'); _origErr(...a); };
<\/script>`;

    // Inject CSS inline
    Object.keys(files).filter((f) => f.endsWith(".css")).forEach((f) => {
      const css = files[f]?.content ?? "";
      html = html.replace(/<link[^>]*rel=["']stylesheet["'][^>]*>/gi, `<style>${css}</style>`);
      html = html.replace(/<link[^>]*href=["'][^"']*\.css["'][^>]*>/gi, `<style>${css}</style>`);
    });

    // Inject JS inline
    Object.keys(files).filter((f) => f.endsWith(".js")).forEach((f) => {
      const js = files[f]?.content ?? "";
      html = html.replace(/<script[^>]*src=["'][^"']*\.js["'][^>]*><\/script>/gi, `<script>${js}<\/script>`);
    });

    // Insert capture script right after <head> or at top
    if (html.includes("<head>")) {
      html = html.replace("<head>", "<head>" + captureScript);
    } else {
      html = captureScript + html;
    }

    setPreviewSrcDoc(html);
  }

  // ─── Actions ───────────────────────────────────────────────────────────────
  function approve(id) { socket.emit("room:approve", { roomId, targetSocketId: id }); setPendingRequests((p) => p.filter((r) => r.socketId !== id)); }
  function deny(id)    { socket.emit("room:deny",    { roomId, targetSocketId: id }); setPendingRequests((p) => p.filter((r) => r.socketId !== id)); }
  function kick(id)    { socket.emit("room:kick",    { roomId, targetSocketId: id }); }

  function sendMessage() {
    const msg = chatText.trim();
    if (!msg) return;
    socket.emit("chat:message", { roomId, message: msg });
    socket.emit("chat:stopped_typing", { roomId });
    setChatText("");
  }

  function handleChatTyping(e) {
    setChatText(e.target.value);
    socket.emit("chat:typing", { roomId });
    clearTimeout(typingTimerRef.current);
    typingTimerRef.current = setTimeout(() => {
      socket.emit("chat:stopped_typing", { roomId });
    }, 1500);
  }

  function approveDelete(filename) {
    socket.emit("file:delete_approve", { roomId, filename });
    setDeleteRequests((p) => p.filter((r) => r.filename !== filename));
  }
  function denyDelete(filename) {
    const req = deleteRequests.find((r) => r.filename === filename);
    if (req) socket.emit("file:delete_deny", { roomId, filename, requesterSocketId: req.socketId });
    setDeleteRequests((p) => p.filter((r) => r.filename !== filename));
  }

  function handleRestore(version)  { setRestoreConfirm(version); }
  function confirmRestore() {
    socket.emit("history:restore", { roomId, version: restoreConfirm });
    setRestoreConfirm(null); setRightTab(null);
  }

  // Shared by the local (uploader's own) confirm actions and the remote
  // "zip:loaded" broadcast — both need to swap in a whole new file set.
  function applyUploadedFiles(newFiles) {
    Object.values(yjsDocs.current).forEach((doc) => { doc._monacoDispose?.dispose(); doc.destroy(); });
    yjsDocs.current = {};
    setFiles(newFiles);
    const firstFile = Object.keys(newFiles)[0];
    if (firstFile) setActiveFile(firstFile);
    setPreviewVisible(false);
    setProjectType(null);
  }

  async function handleZipUpload(e) {
    // Ref check (not state) — state updates from setZipUploading are async,
    // so a same-tick re-entrant call would still read the old value.
    if (zipUploadInFlight.current) return;
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 100 * 1024 * 1024) { showToast("ZIP must be under 100MB.", "warning"); return; }
    zipUploadInFlight.current = true;
    setZipUploading(true);
    const formData = new FormData();
    formData.append("zip", file); formData.append("roomId", roomId);
    try {
      const res = await fetch("http://localhost:4000/api/upload-zip", { method: "POST", body: formData });
      if (!res.ok) { const err = await res.json().catch(() => ({})); showToast(err.error ?? "Upload failed.", "warning"); return; }
      const { files: extracted } = await res.json();
      setZipConflictData(extracted);
    } catch { showToast("Could not reach server.", "warning"); }
    finally { setZipUploading(false); zipUploadInFlight.current = false; e.target.value = ""; }
  }

  // Both confirm paths update local state immediately — the round trip
  // through the server ("zip:load" -> "zip:loaded") is still emitted so
  // other room members get the update too, but the uploader's own sidebar
  // must not depend on that broadcast making it back before it reflects reality.
  function zipSaveAndReplace() {
    const filesToApply = zipConflictData;
    socket.emit("history:save", { roomId });
    setTimeout(() => {
      socket.emit("zip:load", { roomId, files: filesToApply });
      applyUploadedFiles(filesToApply);
      setZipConflictData(null);
    }, 300);
  }
  function zipReplaceDirectly() {
    socket.emit("zip:load", { roomId, files: zipConflictData });
    applyUploadedFiles(zipConflictData);
    setZipConflictData(null);
  }

  // ── Download project as ZIP ─────────────────────────────────────────────────
  async function downloadZip() {
    try {
      const res = await fetch(`http://localhost:4000/api/export/${roomId}`);
      if (!res.ok) { showToast("Export failed.", "warning"); return; }
      const blob = await res.blob();
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement("a");
      a.href = url; a.download = `codedrive-${roomId}.zip`; a.click();
      URL.revokeObjectURL(url);
    } catch { showToast("Could not download.", "warning"); }
  }

  function copyRoomId() { navigator.clipboard.writeText(roomId).catch(() => {}); showToast("Room ID copied!", "success"); }

  async function handleLeave() {
    onLeave();
  }

  // ── Shareable link ──────────────────────────────────────────────────────────
  function copyShareLink() {
    const passcode = roomData.passcode ?? "";
    const link = `${window.location.origin}?join=${roomId}&pass=${passcode}`;
    navigator.clipboard.writeText(link).catch(() => {});
    showToast("Share link copied!", "success");
  }

  const userList = Object.entries(users);
  const isBrowser = projectType ? isBrowserProject(projectType) : false;

  // ─── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="app-shell">
      <Toast toasts={toasts} />

      {/* ── Restore confirm ──────────────────────────────────────────────── */}
      {restoreConfirm && (
        <div className="modal-overlay">
          <div className="modal-box">
            <h3 className="modal-title">Restore v{restoreConfirm}?</h3>
            <p className="modal-body">This will replace all current files. This cannot be undone.</p>
            <div className="modal-actions">
              <button className="btn-primary" onClick={confirmRestore}>Yes, Restore</button>
              <button className="btn-ghost" onClick={() => setRestoreConfirm(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Project Type Modal ───────────────────────────────────────────── */}
      {showTypeModal && (
        <div className="modal-overlay" onClick={(e) => { if (e.target.className === "modal-overlay") setShowTypeModal(false); }}>
          <div className="modal-box">
            <h3 className="modal-title">What type of project is this?</h3>
            <p className="modal-body">CodeDrive picks the best execution method automatically.</p>
            <div className="project-type-grid">
              <button className="project-type-btn" onClick={() => { setProjectType("frontend"); executeByType("frontend"); }}>
                <span className="project-type-icon">🎨</span>
                <span className="project-type-label">Frontend</span>
                <span className="project-type-desc">React, Vue, HTML/CSS/JS</span>
              </button>
              <button className="project-type-btn" onClick={() => { setProjectType("backend"); executeByType("backend"); }}>
                <span className="project-type-icon">⚙️</span>
                <span className="project-type-label">Backend / Scripts</span>
                <span className="project-type-desc">Node.js, Python, Java, C++</span>
              </button>
              <button className="project-type-btn" onClick={() => { setProjectType("scripts"); executeByType("scripts"); }}>
                <span className="project-type-icon">📝</span>
                <span className="project-type-label">Algorithms</span>
                <span className="project-type-desc">DSA, competitive programming</span>
              </button>
              <button className="project-type-btn" onClick={() => { setProjectType("fullstack"); executeByType("fullstack"); }}>
                <span className="project-type-icon">🚀</span>
                <span className="project-type-label">Full-Stack</span>
                <span className="project-type-desc">Frontend + Backend (AI analysis)</span>
              </button>
            </div>
            <p className="project-type-hint">
              💡 Detected: <strong>{detectProjectType(files)}</strong>
            </p>
            <button className="btn-ghost" style={{ width: "100%", marginTop: "8px" }} onClick={() => setShowTypeModal(false)}>Cancel</button>
          </div>
        </div>
      )}

      {/* ── ZIP conflict modal ───────────────────────────────────────────── */}
      {zipConflictData && (
        <div className="modal-overlay">
          <div className="modal-box">
            <h3 className="modal-title">Upload Project</h3>
            <p className="modal-body">Replace all files with {Object.keys(zipConflictData).length} uploaded files?</p>
            <div className="modal-actions">
              <button className="btn-primary" onClick={zipSaveAndReplace}>💾 Save current first, then replace</button>
              <button className="btn-secondary" onClick={zipReplaceDirectly}>Replace directly</button>
              <button className="btn-ghost" onClick={() => setZipConflictData(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Topbar ──────────────────────────────────────────────────────── */}
      <header className="topbar">
        <div className="topbar-left">
          <h1 className="topbar-brand">CodeDrive</h1>
          <div className="room-id-badge">
            <span>{roomId}</span>
            <button className="btn-ghost copy-btn" onClick={copyRoomId}>Copy</button>
            <button className="btn-ghost copy-btn" onClick={copyShareLink} title="Copy shareable link">🔗</button>
          </div>
        </div>

        <div className="topbar-center">
          {userList.map(([sid, user]) => (
            <div key={sid} className="user-pill" title={user.name}>
              <span className="user-dot" style={{ backgroundColor: user.color }} />
              <span className="user-dot-name">{user.name}</span>
              {user.isHost && <span className="host-badge">HOST</span>}
            </div>
          ))}
        </div>

        <div className="topbar-right">
          <button className={`topbar-action-btn${rightTab === "chat" ? " active" : ""}`}
            onClick={() => setRightTab((p) => p === "chat" ? null : "chat")}>💬 Chat</button>
          <button className={`topbar-action-btn${rightTab === "history" ? " active" : ""}`}
            onClick={() => setRightTab((p) => p === "history" ? null : "history")}>
            🕓 History {snapshots.length > 0 && <span className="history-count">{snapshots.length}</span>}
          </button>
          <button className="topbar-action-btn" onClick={runCode} disabled={isRunning || aiRunning}
            title={projectType ? `Project: ${projectType}` : "Click to run"}>
            {aiRunning ? "🤖 Analyzing…" : isRunning ? "Running…" : "▶ Run"}
          </button>
          {projectType && (
            <button className="project-type-badge" onClick={() => setShowTypeModal(true)} title="Change project type">
              {projectType === "frontend" ? "🎨" : projectType === "backend" ? "⚙️" : projectType === "fullstack" ? "🚀" : "📝"}
              {projectType}
            </button>
          )}
          <button className="topbar-action-btn" onClick={() => socket.emit("history:save", { roomId })}>💾 Save</button>
          <button className="topbar-action-btn" onClick={downloadZip} title="Download project as ZIP">📦 Export</button>
          <button className="btn-ghost topbar-leave" onClick={handleLeave}>Leave</button>
        </div>
      </header>

      {/* ── Pending join requests ─────────────────────────────────────── */}
      {isHost && pendingRequests.length > 0 && (
        <div className="pending-panel">
          <strong>Join Requests</strong>
          {pendingRequests.map((req) => (
            <div key={req.socketId} className="pending-row">
              <span>{req.name} wants to join</span>
              <button className="btn-approve" onClick={() => approve(req.socketId)}>Approve</button>
              <button className="btn-deny"    onClick={() => deny(req.socketId)}>Deny</button>
            </div>
          ))}
        </div>
      )}

      {/* ── Body ─────────────────────────────────────────────────────── */}
      <div className="body-area">

        {/* Left: File Explorer */}
        <div className="file-explorer-panel">
          <FileExplorer
            files={files} activeFile={activeFile} roomId={roomId}
            isHost={isHost} userName={userName} onFileClick={setActiveFile}
            deleteRequests={deleteRequests} onApproveDelete={approveDelete}
            onDenyDelete={denyDelete} userPresence={userPresence} users={users}
          />
          <div className="explorer-members">
            <p className="sidebar-label">Members</p>
            {userList.map(([sid, user]) => (
              <div key={sid} className="member-chip"
                style={{ background: user.color + "22", border: `1px solid ${user.color}55`, color: user.color }}>
                <span className="member-name">{user.name}</span>
                {user.isHost && <span className="member-host-badge">HOST</span>}
                {isHost && sid !== socket.id && (
                  <button className="member-kick" onClick={() => kick(sid)} style={{ color: user.color }}>✕</button>
                )}
              </div>
            ))}
          </div>
          <div className="explorer-zip">
            <input type="file" accept=".zip" ref={zipInputRef} style={{ display: "none" }} onChange={handleZipUpload} />
            <button className="zip-upload-btn" onClick={() => zipInputRef.current?.click()} disabled={zipUploading}>
              {zipUploading ? "Uploading…" : "📦 Upload ZIP"}
            </button>
          </div>
        </div>

        {/* Centre: Editor + Preview + Bottom panel */}
        <div className="editor-area">

          {/* Editor + resizable preview side by side */}
          <div className="editor-preview-row">

            {/* Editor column */}
            <div className="editor-column" style={{ flex: 1, minWidth: 0 }}>
              <div className="editor-tabs">
                <div className="editor-tab editor-tab--active"><span>{activeFile}</span></div>
                <div className="editor-tabs-right">
                  <button
                    className={`editor-view-tab${!previewVisible ? " editor-view-tab--active" : ""}`}
                    onClick={() => { setBottomTab("terminal"); setBottomOpen(true); }}
                  >Terminal</button>
                  <button
                    className={`editor-view-tab${previewVisible ? " editor-view-tab--active" : ""}${!isBrowser ? " editor-view-tab--disabled" : ""}`}
                    onClick={() => { if (isBrowser) { setPreviewVisible(true); setBottomTab("console"); setBottomOpen(true); } }}
                    title={!isBrowser ? "Preview only for browser projects" : "Show Preview"}
                  >Preview</button>
                </div>
              </div>
              <section className="editor-panel">
                <Editor
                  key={activeFile}
                  height="100%"
                  theme="vs-dark"
                  language={currentLanguage}
                  defaultValue={files[activeFile]?.content ?? ""}
                  onMount={handleEditorDidMount}
                  options={{ minimap: { enabled: false }, fontSize: 14, wordWrap: "on", scrollBeyondLastLine: false }}
                />
              </section>
            </div>

            {/* Drag handle + Preview panel (only for browser projects) */}
            {previewVisible && (
              <>
                <div className="preview-drag-handle" onMouseDown={onDragStart} title="Drag to resize" />
                <div className="preview-side-panel" style={{ width: previewWidth }}>
                  <div className="preview-side-header">
                    <span>🌐 Preview</span>
                    <button className="btn-ghost" style={{ fontSize: "12px" }}
                      onClick={() => setPreviewVisible(false)}>✕</button>
                  </div>
                  {sandpackActive ? (
                    <iframe
                      className="preview-iframe"
                      title="Sandpack Preview"
                      src={`https://codesandbox.io/embed/new?template=${getSandpackTemplate(files)}&hidenavigation=1&theme=dark&files=${encodeURIComponent(JSON.stringify(
                        Object.fromEntries(Object.entries(files).map(([k, v]) => ["/" + k, { content: v.content ?? "" }]))
                      ))}`}
                      sandbox="allow-forms allow-modals allow-popups allow-presentation allow-same-origin allow-scripts"
                      allow="accelerometer; camera; encrypted-media; geolocation; gyroscope; microphone; midi; payment; usb; xr-spatial-tracking"
                    />
                  ) : (
                    <iframe
                      ref={previewIframeRef}
                      className="preview-iframe"
                      title="Live Preview"
                      sandbox="allow-scripts allow-same-origin"
                      srcDoc={previewSrcDoc || "<p style='font-family:sans-serif;padding:20px;color:#888'>Click ▶ Run to see preview.</p>"}
                    />
                  )}
                </div>
              </>
            )}
          </div>

          {/* Bottom panel: Terminal + Console tabs */}
          <div className={`bottom-panel${bottomOpen ? " bottom-panel--open" : ""}`}>
            <div className="bottom-panel-header">
              <div className="bottom-tabs">
                <button className={`bottom-tab${bottomTab === "terminal" ? " bottom-tab--active" : ""}`}
                  onClick={() => { setBottomTab("terminal"); setBottomOpen(true); }}>
                  Terminal
                </button>
                <button
                  className={`bottom-tab${bottomTab === "console" ? " bottom-tab--active" : ""}${!isBrowser ? " bottom-tab--disabled" : ""}`}
                  onClick={() => { if (isBrowser) { setBottomTab("console"); setBottomOpen(true); } }}
                  title={!isBrowser ? "Console available for browser projects only" : ""}
                >
                  Console {consoleLines.length > 0 && <span className="console-count">{consoleLines.length}</span>}
                </button>
              </div>
              <div className="bottom-panel-actions">
                {runByUser && (
                  <span className="run-by-label">▶ Run by {runByUser}</span>
                )}
                <button className="btn-ghost" style={{ fontSize: "11px" }}
                  onClick={() => { setOutputLines(null); setConsoleLines([]); setRunByUser(null); }}>
                  Clear
                </button>
                <button className="btn-ghost" style={{ fontSize: "14px" }}
                  onClick={() => setBottomOpen((p) => !p)}>
                  {bottomOpen ? "▼" : "▲"}
                </button>
              </div>
            </div>

            {bottomOpen && (
              <pre className="bottom-pre">
                {bottomTab === "terminal" && (
                  outputLines === null
                    ? <span className="output-meta">Run your code to see output here.</span>
                    : outputLines.map((line, i) => (
                        <span key={i} className={`output-line output-${line.type}`}>{line.text}{"\n"}</span>
                      ))
                )}
                {bottomTab === "console" && (
                  consoleLines.length === 0
                    ? <span className="output-meta">Console output will appear here after running a browser project.</span>
                    : consoleLines.map((line, i) => (
                        <span key={i} className={`output-line output-${line.type}`}>{line.text}{"\n"}</span>
                      ))
                )}
              </pre>
            )}
          </div>
        </div>

        {/* Right: Chat / History */}
        <div className={`right-panel${rightTab ? " right-panel--open" : ""}`}>
          <div className="right-panel-tabs">
            <button className={`rp-tab${rightTab === "chat" ? " rp-tab--active" : ""}`}
              onClick={() => setRightTab((p) => p === "chat" ? null : "chat")}>💬 Chat</button>
            <button className={`rp-tab${rightTab === "history" ? " rp-tab--active" : ""}`}
              onClick={() => setRightTab((p) => p === "history" ? null : "history")}>🕓 History</button>
            <button className="rp-close btn-ghost" onClick={() => setRightTab(null)}>✕</button>
          </div>

          {rightTab === "chat" && (
            <div className="rp-content">
              <div className="messages">
                {messages.length === 0 && <p className="no-messages">No messages yet. Say hi!</p>}
                {messages.map((msg) => (
                  <article key={msg.id}>
                    <strong style={{ color: users[msg.socketId]?.color ?? "#888" }}>{msg.userName}</strong>
                    <p>{msg.message}</p>
                  </article>
                ))}
                <div ref={messagesEndRef} />
              </div>
              {typingUsers.length > 0 && (
                <div className="typing-indicator">
                  <span className="typing-dots"><span/><span/><span/></span>
                  {typingUsers.map((u) => u.userName).join(", ")} {typingUsers.length === 1 ? "is" : "are"} typing…
                </div>
              )}
              <div className="chat-input">
                <input value={chatText} onChange={handleChatTyping}
                  onKeyDown={(e) => { if (e.key === "Enter") sendMessage(); }} placeholder="Send a message…" />
                <button onClick={sendMessage}>Send</button>
              </div>
            </div>
          )}

          {rightTab === "history" && (
            <div className="rp-content history-content">
              {snapshots.length === 0 ? (
                <div className="history-empty">
                  <p>No saved versions yet.</p>
                  <p className="history-empty-hint">Click "💾 Save" to save the current state.</p>
                </div>
              ) : (
                <div className="snapshot-list">
                  {[...snapshots].reverse().map((snap) => (
                    <button key={snap.version}
                      className={`snapshot-item${previewVersion === snap.version ? " snapshot-item--active" : ""}`}
                      onClick={() => { setPreviewLoading(true); setPreviewFiles(null); socket.emit("history:view", { roomId, version: snap.version }); }}>
                      <div className="snapshot-top">
                        <span className="snapshot-version">v{snap.version}</span>
                        <span className="snapshot-time">{formatTime(snap.timestamp)}</span>
                      </div>
                      <div className="snapshot-by">
                        <span className="snapshot-dot" style={{ background: snap.savedByColor }} />
                        {snap.savedBy}
                      </div>
                      <button className="snapshot-restore-btn"
                        onClick={(e) => { e.stopPropagation(); handleRestore(snap.version); }}>
                        Restore
                      </button>
                    </button>
                  ))}
                </div>
              )}
              {previewLoading && <div className="snapshot-preview-loading">Loading…</div>}
              {previewFiles && !previewLoading && (
                <div className="snapshot-preview">
                  <div className="snapshot-preview-header">
                    <span>v{previewVersion} preview</span>
                    <select className="snapshot-file-select" value={previewActiveFile ?? ""}
                      onChange={(e) => setPreviewActiveFile(e.target.value)}>
                      {Object.keys(previewFiles).map((f) => <option key={f} value={f}>{f}</option>)}
                    </select>
                  </div>
                  <div className="snapshot-preview-editor">
                    <Editor height="100%" theme="vs-dark"
                      language={langFromFilename(previewActiveFile ?? "")}
                      value={previewActiveFile ? (previewFiles[previewActiveFile] ?? "") : ""}
                      options={{ readOnly: true, minimap: { enabled: false }, fontSize: 12, wordWrap: "on" }} />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

      </div>
    </div>
  );
}
