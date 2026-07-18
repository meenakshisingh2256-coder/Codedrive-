import React, { useEffect, useRef, useState } from "react";
import Editor from "@monaco-editor/react";
import { socket } from "../socket.js";

const STARTER_CODE = {
  javascript: `console.log("Hello from CodeDrive");`,
  python:     `print("Hello from CodeDrive")`,
  java:       `public class Main {\n  public static void main(String[] args) {\n    System.out.println("Hello from CodeDrive");\n  }\n}`,
  cpp:        `#include <iostream>\nusing namespace std;\n\nint main() {\n  cout << "Hello from CodeDrive" << endl;\n  return 0;\n}`,
};

const MONACO_LANG = { javascript: "javascript", python: "python", java: "java", cpp: "cpp" };
const LANG_LABELS  = { javascript: "JavaScript", python: "Python", java: "Java", cpp: "C++" };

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
  if (!result.output && !result.stderr) lines.push({ text: "Program finished with no output.", type: "meta" });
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

// ─── RoomScreen ───────────────────────────────────────────────────────────────

export default function RoomScreen({ roomData, setRoomData, onLeave }) {
  const { roomId, userName, isHost } = roomData;

  // ── Editor ──────────────────────────────────────────────────────────────────
  const [code, setCode]         = useState(roomData.code || STARTER_CODE[roomData.language]);
  const [language, setLanguage] = useState(roomData.language || "javascript");
  const editorRef               = useRef(null);
  const monacoRef               = useRef(null);
  const previousCode            = useRef(code);

  // ── Users ───────────────────────────────────────────────────────────────────
  const [users, setUsers] = useState(roomData.users || {});

  // ── Line locks ──────────────────────────────────────────────────────────────
  const [lineLocks, setLineLocks] = useState({});
  const currentLine               = useRef(null);
  const decorationsRef            = useRef([]);

  // ── Pending requests ────────────────────────────────────────────────────────
  const [pendingRequests, setPendingRequests] = useState([]);

  // ── Chat ────────────────────────────────────────────────────────────────────
  const [messages, setMessages] = useState([]);
  const [chatText, setChatText] = useState("");
  const messagesEndRef          = useRef(null);

  // ── Output ──────────────────────────────────────────────────────────────────
  const [outputLines, setOutputLines] = useState(null);
  const [isRunning, setIsRunning]     = useState(false);
  const [outputOpen, setOutputOpen]   = useState(false);

  // ── History ─────────────────────────────────────────────────────────────────
  const [snapshots, setSnapshots]           = useState(roomData.snapshots || []);
  const [previewCode, setPreviewCode]       = useState(null);   // { code, language, version }
  const [previewLoading, setPreviewLoading] = useState(false);

  // ── Panels ──────────────────────────────────────────────────────────────────
  const [sidebar, setSidebar]       = useState(null);             // null | "open"
  const [rightTab, setRightTab]     = useState(null);             // null | "chat" | "history"

  // ── Toasts ──────────────────────────────────────────────────────────────────
  const [toasts, setToasts] = useState([]);

  function showToast(message, type = "info") {
    const id = Date.now() + Math.random();
    setToasts((p) => [...p, { id, message, type }]);
    setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 3500);
  }

  // ─── Socket events ─────────────────────────────────────────────────────────
  useEffect(() => {
    socket.on("code:update", ({ code: newCode }) => {
      setCode(newCode);
      previousCode.current = newCode;
    });

    socket.on("language:changed", ({ language: lang, changedBy }) => {
      setLanguage(lang);
      setCode(STARTER_CODE[lang]);
      previousCode.current = STARTER_CODE[lang];
      showToast(`${changedBy} changed language to ${lang}`, "info");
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

    socket.on("line:locked", ({ lineNumber, socketId, userName: lu, color }) => {
      setLineLocks((p) => ({ ...p, [lineNumber]: { socketId, userName: lu, color } }));
    });

    socket.on("line:released", ({ lineNumber }) => {
      setLineLocks((p) => { const n = { ...p }; delete n[lineNumber]; return n; });
    });

    socket.on("line:blocked", ({ message }) => showToast(message, "warning"));

    socket.on("chat:message", (msg) => setMessages((p) => [...p, msg]));

    // History events
    socket.on("history:updated", ({ snapshots: snaps }) => {
      setSnapshots(snaps);
      showToast("Version saved ✓", "success");
    });

    socket.on("history:snapshot_code", ({ code: snapCode, language: snapLang, version }) => {
      setPreviewCode({ code: snapCode, language: snapLang, version });
      setPreviewLoading(false);
    });

    const hb = setInterval(() => socket.emit("heartbeat", { roomId }), 3000);

    return () => {
      socket.off("code:update"); socket.off("language:changed");
      socket.off("room:users_updated"); socket.off("room:host_changed");
      socket.off("room:join_request"); socket.off("line:locked");
      socket.off("line:released"); socket.off("line:blocked");
      socket.off("chat:message"); socket.off("history:updated");
      socket.off("history:snapshot_code");
      clearInterval(hb);
    };
  }, [roomId]);

  // ─── Scroll chat ───────────────────────────────────────────────────────────
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // ─── Monaco decorations ────────────────────────────────────────────────────
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;

    const newDecs = Object.entries(lineLocks).map(([lineNum, lock]) => ({
      range: new monaco.Range(Number(lineNum), 1, Number(lineNum), 1),
      options: {
        isWholeLine: true,
        className: "line-lock-decoration",
        overviewRuler: { color: lock.color, position: monaco.editor.OverviewRulerLane.Left },
        hoverMessage: { value: `**${lock.userName}** is editing this line` },
      },
    }));

    const styleId = "lock-styles";
    let styleEl = document.getElementById(styleId);
    if (!styleEl) { styleEl = document.createElement("style"); styleEl.id = styleId; document.head.appendChild(styleEl); }
    styleEl.textContent = Object.entries(lineLocks).map(([, lock]) =>
      `.monaco-editor .line-lock-decoration { background: ${lock.color}18 !important; border-left: 2px solid ${lock.color} !important; }`
    ).join("\n");

    decorationsRef.current = editor.deltaDecorations(decorationsRef.current, newDecs);
  }, [lineLocks]);

  // ─── Monaco mount ──────────────────────────────────────────────────────────
  function handleEditorDidMount(editor, monaco) {
    editorRef.current = editor;
    monacoRef.current = monaco;

    editor.onDidChangeCursorPosition((e) => {
      const newLine = e.position.lineNumber;
      if (newLine === currentLine.current) return;
      if (currentLine.current !== null)
        socket.emit("line:release", { roomId, lineNumber: currentLine.current });
      currentLine.current = newLine;
      socket.emit("line:lock", { roomId, lineNumber: newLine });
    });
  }

  function handleCodeChange(value) {
    const next = value ?? "";
    previousCode.current = next;
    setCode(next);
    socket.emit("code:update", { roomId, code: next });
  }

  // ─── Actions ───────────────────────────────────────────────────────────────
  function handleLanguageChange(lang) {
    socket.emit("language:change", { roomId, language: lang });
    setSidebar(null);
  }

  function approve(id) {
    socket.emit("room:approve", { roomId, targetSocketId: id });
    setPendingRequests((p) => p.filter((r) => r.socketId !== id));
  }

  function deny(id) {
    socket.emit("room:deny", { roomId, targetSocketId: id });
    setPendingRequests((p) => p.filter((r) => r.socketId !== id));
  }

  function kick(id) { socket.emit("room:kick", { roomId, targetSocketId: id }); }

  function sendMessage() {
    const msg = chatText.trim();
    if (!msg) return;
    socket.emit("chat:message", { roomId, message: msg });
    setChatText("");
  }

  function saveVersion() {
    socket.emit("history:save", { roomId });
  }

  function viewSnapshot(version) {
    setPreviewLoading(true);
    setPreviewCode(null);
    socket.emit("history:view", { roomId, version });
  }

  async function runCode() {
    setIsRunning(true);
    setOutputOpen(true);
    setOutputLines([{ text: "Running…", type: "meta" }]);
    try {
      const res = await fetch("http://localhost:4000/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language, code }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setOutputLines([{ text: err.error ?? `Server error: ${res.status}`, type: "stderr" }]);
        return;
      }
      setOutputLines(parseRunResult(await res.json()));
    } catch {
      setOutputLines([{ text: "Could not reach the backend server.", type: "stderr" }]);
    } finally {
      setIsRunning(false);
    }
  }

  function copyRoomId() {
    navigator.clipboard.writeText(roomId).catch(() => {});
    showToast("Room ID copied!", "success");
  }

  function openRightTab(tab) {
    setRightTab((p) => (p === tab ? null : tab));
  }

  // ─── Render ────────────────────────────────────────────────────────────────
  const userList = Object.entries(users);

  return (
    <div className="app-shell">
      <Toast toasts={toasts} />

      {/* ── Topbar ──────────────────────────────────────────────────────── */}
      <header className="topbar">
        <div className="topbar-left">
          <button
            className={`menu-btn${sidebar ? " menu-btn--active" : ""}`}
            onClick={() => setSidebar((p) => (p ? null : "open"))}
            title="Menu"
          >
            <span /><span /><span />
          </button>
          <h1 className="topbar-brand">CodeDrive</h1>
          <div className="room-id-badge">
            <span>{roomId}</span>
            <button className="btn-ghost copy-btn" onClick={copyRoomId}>Copy</button>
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
          <button
            className={`topbar-action-btn${rightTab === "chat" ? " active" : ""}`}
            onClick={() => openRightTab("chat")}
          >💬 Chat</button>
          <button
            className={`topbar-action-btn${rightTab === "history" ? " active" : ""}`}
            onClick={() => openRightTab("history")}
          >🕓 History {snapshots.length > 0 && <span className="history-count">{snapshots.length}</span>}</button>
          <button className="btn-ghost topbar-leave" onClick={onLeave}>Leave</button>
        </div>
      </header>

      {/* ── Pending requests ─────────────────────────────────────────── */}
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

        {/* ── Left slide-out sidebar ──────────────────────────────────── */}
        <div className={`sidebar${sidebar ? " sidebar--open" : ""}`}>

          {/* Run */}
          <div className="sidebar-section">
            <p className="sidebar-label">Run</p>
            <button className="sidebar-run-btn" onClick={() => { runCode(); setSidebar(null); }} disabled={isRunning}>
              {isRunning ? "Running…" : "▶  Run Code"}
            </button>
          </div>

          <div className="sidebar-divider" />

          {/* Save version */}
          <div className="sidebar-section">
            <p className="sidebar-label">Version History</p>
            <button className="sidebar-save-btn" onClick={() => { saveVersion(); setSidebar(null); }}>
              💾  Save Version
            </button>
          </div>

          <div className="sidebar-divider" />

          {/* Language */}
          <div className="sidebar-section">
            <p className="sidebar-label">
              Language {!isHost && <span className="sidebar-hint">(host only)</span>}
            </p>
            <div className="lang-options">
              {Object.entries(LANG_LABELS).map(([key, label]) => (
                <button
                  key={key}
                  className={`lang-btn${language === key ? " lang-btn--active" : ""}`}
                  onClick={() => isHost && handleLanguageChange(key)}
                  disabled={!isHost}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="sidebar-divider" />

          {/* Members */}
          <div className="sidebar-section">
            <p className="sidebar-label">Members</p>
            <div className="members-list">
              {userList.map(([sid, user]) => (
                <div
                  key={sid}
                  className="member-chip"
                  style={{
                    background: user.color + "22",
                    border: `1px solid ${user.color}55`,
                    color: user.color,
                  }}
                >
                  <span className="member-name">{user.name}</span>
                  {user.isHost && <span className="member-host-badge">HOST</span>}
                  {isHost && sid !== socket.id && (
                    <button
                      className="member-kick"
                      onClick={() => kick(sid)}
                      style={{ color: user.color }}
                    >✕</button>
                  )}
                </div>
              ))}
            </div>
          </div>

        </div>

        {sidebar && <div className="sidebar-overlay" onClick={() => setSidebar(null)} />}

        {/* ── Editor + Output ──────────────────────────────────────────── */}
        <div className="editor-column">
          <section className="editor-panel">
            <Editor
              height="100%"
              theme="vs-dark"
              language={MONACO_LANG[language]}
              value={code}
              onChange={handleCodeChange}
              onMount={handleEditorDidMount}
              options={{ minimap: { enabled: false }, fontSize: 14, wordWrap: "on", scrollBeyondLastLine: false }}
            />
          </section>

          <div className={`output-tray${outputOpen ? " output-tray--open" : ""}`}>
            <div className="output-tray-header" onClick={() => setOutputOpen((p) => !p)}>
              <span>Output</span>
              <span className="output-tray-chevron">{outputOpen ? "▼" : "▲"}</span>
            </div>
            {outputOpen && (
              <pre className="output-pre">
                {outputLines === null
                  ? <span className="output-meta">Run your code to see output here.</span>
                  : outputLines.map((line, i) => (
                      <span key={i} className={`output-line output-${line.type}`}>{line.text}{"\n"}</span>
                    ))
                }
              </pre>
            )}
          </div>
        </div>

        {/* ── Right panel (Chat | History) ─────────────────────────────── */}
        <div className={`right-panel${rightTab ? " right-panel--open" : ""}`}>

          {/* Tab bar */}
          <div className="right-panel-tabs">
            <button
              className={`rp-tab${rightTab === "chat" ? " rp-tab--active" : ""}`}
              onClick={() => openRightTab("chat")}
            >💬 Chat</button>
            <button
              className={`rp-tab${rightTab === "history" ? " rp-tab--active" : ""}`}
              onClick={() => openRightTab("history")}
            >🕓 History</button>
            <button className="rp-close btn-ghost" onClick={() => setRightTab(null)}>✕</button>
          </div>

          {/* ── Chat tab ──────────────────────────────────────────────── */}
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
              <div className="chat-input">
                <input
                  value={chatText}
                  onChange={(e) => setChatText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") sendMessage(); }}
                  placeholder="Send a message…"
                />
                <button onClick={sendMessage}>Send</button>
              </div>
            </div>
          )}

          {/* ── History tab ───────────────────────────────────────────── */}
          {rightTab === "history" && (
            <div className="rp-content history-content">
              {snapshots.length === 0 ? (
                <div className="history-empty">
                  <p>No saved versions yet.</p>
                  <p className="history-empty-hint">Click "Save Version" in the menu to save the current state.</p>
                </div>
              ) : (
                <div className="snapshot-list">
                  {[...snapshots].reverse().map((snap) => (
                    <button
                      key={snap.version}
                      className={`snapshot-item${previewCode?.version === snap.version ? " snapshot-item--active" : ""}`}
                      onClick={() => viewSnapshot(snap.version)}
                    >
                      <div className="snapshot-top">
                        <span className="snapshot-version">v{snap.version}</span>
                        <span className="snapshot-time">{formatTime(snap.timestamp)}</span>
                      </div>
                      <div className="snapshot-by">
                        <span
                          className="snapshot-dot"
                          style={{ background: snap.savedByColor }}
                        />
                        {snap.savedBy} · {snap.language}
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {/* Preview area */}
              {previewLoading && (
                <div className="snapshot-preview-loading">Loading…</div>
              )}
              {previewCode && !previewLoading && (
                <div className="snapshot-preview">
                  <div className="snapshot-preview-header">
                    <span>v{previewCode.version} preview</span>
                    <span className="snapshot-preview-lang">{previewCode.language}</span>
                  </div>
                  <div className="snapshot-preview-editor">
                    <Editor
                      height="100%"
                      theme="vs-dark"
                      language={MONACO_LANG[previewCode.language]}
                      value={previewCode.code}
                      options={{
                        readOnly: true,
                        minimap: { enabled: false },
                        fontSize: 12,
                        wordWrap: "on",
                        scrollBeyondLastLine: false,
                        lineNumbers: "on",
                      }}
                    />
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
