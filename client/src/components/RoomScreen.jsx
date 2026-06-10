import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Editor from "@monaco-editor/react";
import { socket } from "../socket.js";

const STARTER_CODE = {
  javascript: `console.log("Hello from CodeDrive");`,
  python:     `print("Hello from CodeDrive")`,
  java:       `public class Main {\n  public static void main(String[] args) {\n    System.out.println("Hello from CodeDrive");\n  }\n}`,
  cpp:        `#include <iostream>\nusing namespace std;\n\nint main() {\n  cout << "Hello from CodeDrive" << endl;\n  return 0;\n}`,
};

const MONACO_LANG = {
  javascript: "javascript",
  python:     "python",
  java:       "java",
  cpp:        "cpp",
};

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
  if (!result.output && !result.stderr) lines.push({ text: "Program finished with no output.", type: "meta" });
  if (result.exitCode !== null && result.exitCode !== 0) lines.push({ text: `── exited with code ${result.exitCode} ──`, type: "meta" });
  return lines;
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
  const { roomId, passcode, userName, isHost } = roomData;

  // ── Editor state ────────────────────────────────────────────────────────────
  const [code, setCode]         = useState(roomData.code || STARTER_CODE[roomData.language]);
  const [language, setLanguage] = useState(roomData.language || "javascript");
  const editorRef               = useRef(null);
  const monacoRef               = useRef(null);
  const previousCode            = useRef(code);

  // ── Users & presence ────────────────────────────────────────────────────────
  const [users, setUsers]       = useState(roomData.users || {});

  // ── Line locks ──────────────────────────────────────────────────────────────
  // { lineNumber → { socketId, userName, color } }
  const [lineLocks, setLineLocks]   = useState({});
  const currentLine                 = useRef(null);
  const decorationsRef              = useRef([]);

  // ── Host approval panel ─────────────────────────────────────────────────────
  const [pendingRequests, setPendingRequests] = useState([]);
  // [{ socketId, name }]

  // ── Chat ────────────────────────────────────────────────────────────────────
  const [messages, setMessages] = useState([]);
  const [chatText, setChatText] = useState("");
  const messagesEndRef          = useRef(null);

  // ── Output ──────────────────────────────────────────────────────────────────
  const [outputLines, setOutputLines] = useState(null);
  const [isRunning, setIsRunning]     = useState(false);

  // ── Toasts ──────────────────────────────────────────────────────────────────
  const [toasts, setToasts]   = useState([]);

  // ─── Toast helper ──────────────────────────────────────────────────────────
  function showToast(message, type = "info") {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3500);
  }

  // ─── Socket events ─────────────────────────────────────────────────────────
  useEffect(() => {
    // Someone else updated the code
    socket.on("code:update", ({ code: newCode }) => {
      setCode(newCode);
      previousCode.current = newCode;
    });

    // Host changed the language
    socket.on("language:changed", ({ language: lang, changedBy }) => {
      setLanguage(lang);
      setCode(STARTER_CODE[lang]);
      previousCode.current = STARTER_CODE[lang];
      showToast(`${changedBy} changed language to ${lang}`, "info");
    });

    // User list updated (join, leave, kick)
    socket.on("room:users_updated", ({ users: updatedUsers }) => {
      setUsers(updatedUsers);
    });

    // Host changed (primary host rejoined or temp host promoted)
    socket.on("room:host_changed", ({ newHostSocketId, message }) => {
      if (message) showToast(message, "info");
      // If this socket is the new host, update isHost
      if (newHostSocketId === socket.id) {
        setRoomData((prev) => ({ ...prev, isHost: true }));
      }
    });

    // New join request — only host sees this
    socket.on("room:join_request", ({ socketId, name }) => {
      setPendingRequests((prev) => [...prev, { socketId, name }]);
      showToast(`${name} wants to join`, "info");
    });

    // Line locked by someone else
    socket.on("line:locked", ({ lineNumber, socketId, userName: lockUser, color }) => {
      setLineLocks((prev) => ({ ...prev, [lineNumber]: { socketId, userName: lockUser, color } }));
    });

    // Line released by someone else
    socket.on("line:released", ({ lineNumber }) => {
      setLineLocks((prev) => {
        const next = { ...prev };
        delete next[lineNumber];
        return next;
      });
    });

    // This user was blocked from a line
    socket.on("line:blocked", ({ message }) => {
      showToast(message, "warning");
    });

    // Chat message
    socket.on("chat:message", (msg) => {
      setMessages((prev) => [...prev, msg]);
    });

    // Heartbeat — sent every 3 seconds to keep line locks alive
    const heartbeatInterval = setInterval(() => {
      socket.emit("heartbeat", { roomId });
    }, 3000);

    return () => {
      socket.off("code:update");
      socket.off("language:changed");
      socket.off("room:users_updated");
      socket.off("room:host_changed");
      socket.off("room:join_request");
      socket.off("line:locked");
      socket.off("line:released");
      socket.off("line:blocked");
      socket.off("chat:message");
      clearInterval(heartbeatInterval);
    };
  }, [roomId]);

  // ─── Scroll chat to bottom on new message ──────────────────────────────────
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // ─── Monaco decorations for line locks ─────────────────────────────────────
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;

    // Build new decorations from current lineLocks
    const newDecorations = Object.entries(lineLocks).map(([lineNum, lock]) => ({
      range: new monaco.Range(Number(lineNum), 1, Number(lineNum), 1),
      options: {
        isWholeLine:       true,
        className:         "line-lock-decoration",
        // Inline style via Monaco's custom CSS class + CSS variable trick
        // We set a data attribute and use CSS to apply the right color
        glyphMarginHoverMessage: { value: `Editing: ${lock.userName}` },
        overviewRuler: {
          color:    lock.color,
          position: monaco.editor.OverviewRulerLane.Left,
        },
        // Store color and username in the decoration for tooltip
        hoverMessage: { value: `**${lock.userName}** is editing this line` },
        // Apply background color via inline style using a sticker approach
        afterContentClassName: `lock-tag-${lock.socketId.slice(0, 6)}`,
      },
    }));

    // Apply dynamic CSS for each user's color
    const styleId = "lock-decoration-styles";
    let styleEl = document.getElementById(styleId);
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = styleId;
      document.head.appendChild(styleEl);
    }

    const cssRules = Object.entries(lineLocks).map(([, lock]) => {
      const safeId = lock.socketId.slice(0, 6);
      return `
        .lock-tag-${safeId}::after {
          content: '';
        }
      `;
    }).join("\n");

    // Build per-line background color rules using Monaco line number selectors
    // We inject a global CSS rule for each locked line
    const lineRules = Object.entries(lineLocks).map(([lineNum, lock]) => `
      .monaco-editor .view-lines .view-line:nth-child(${lineNum}) {
        background-color: ${lock.color}22 !important;
        border-left: 3px solid ${lock.color} !important;
      }
    `).join("\n");

    styleEl.textContent = cssRules + lineRules;

    decorationsRef.current = editor.deltaDecorations(decorationsRef.current, newDecorations);
  }, [lineLocks]);

  // ─── Monaco cursor change → line lock/release ──────────────────────────────
  function handleEditorDidMount(editor, monaco) {
    editorRef.current  = editor;
    monacoRef.current  = monaco;

    editor.onDidChangeCursorPosition((e) => {
      const newLine = e.position.lineNumber;
      if (newLine === currentLine.current) return;

      // Release previous line
      if (currentLine.current !== null) {
        socket.emit("line:release", { roomId, lineNumber: currentLine.current });
      }

      // Try to lock new line
      currentLine.current = newLine;
      socket.emit("line:lock", { roomId, lineNumber: newLine });
    });

    // Override mouse down to check for hard block before cursor moves
    editor.onMouseDown((e) => {
      if (!e.target.position) return;
      const clickedLine = e.target.position.lineNumber;
      const lock = lineLocks[clickedLine];
      if (lock && lock.socketId !== socket.id) {
        showToast(`${lock.userName} is editing line ${clickedLine}`, "warning");
        // Prevent cursor move by immediately moving it back
        // (line:blocked event from server will also fire)
      }
    });
  }

  // ─── Code change ───────────────────────────────────────────────────────────
  function handleCodeChange(value) {
    const nextCode = value ?? "";
    previousCode.current = nextCode;
    setCode(nextCode);
    socket.emit("code:update", { roomId, code: nextCode });
  }

  // ─── Language change (host only) ───────────────────────────────────────────
  function handleLanguageChange(e) {
    const lang = e.target.value;
    socket.emit("language:change", { roomId, language: lang });
  }

  // ─── Approve / Deny ────────────────────────────────────────────────────────
  function approve(targetSocketId) {
    socket.emit("room:approve", { roomId, targetSocketId });
    setPendingRequests((prev) => prev.filter((r) => r.socketId !== targetSocketId));
  }

  function deny(targetSocketId) {
    socket.emit("room:deny", { roomId, targetSocketId });
    setPendingRequests((prev) => prev.filter((r) => r.socketId !== targetSocketId));
  }

  // ─── Kick ──────────────────────────────────────────────────────────────────
  function kick(targetSocketId) {
    socket.emit("room:kick", { roomId, targetSocketId });
  }

  // ─── Chat ──────────────────────────────────────────────────────────────────
  function sendMessage() {
    const msg = chatText.trim();
    if (!msg) return;
    socket.emit("chat:message", { roomId, message: msg });
    setChatText("");
  }

  // ─── Run code ──────────────────────────────────────────────────────────────
  async function runCode() {
    setIsRunning(true);
    setOutputLines([{ text: "Running…", type: "meta" }]);
    try {
      const res = await fetch("http://localhost:4000/api/run", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ language, code }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setOutputLines([{ text: err.error ?? `Server error: ${res.status}`, type: "stderr" }]);
        return;
      }
      const result = await res.json();
      setOutputLines(parseRunResult(result));
    } catch {
      setOutputLines([{ text: "Could not reach the backend server.", type: "stderr" }]);
    } finally {
      setIsRunning(false);
    }
  }

  // ─── Copy room ID ──────────────────────────────────────────────────────────
  function copyRoomId() {
    navigator.clipboard.writeText(roomId).catch(() => {});
    showToast("Room ID copied!", "success");
  }

  // ─── Render ────────────────────────────────────────────────────────────────

  const userList = Object.entries(users);
  const lineCount = useMemo(() => code.split("\n").length, [code]);

  return (
    <div className="app-shell">
      <Toast toasts={toasts} />

      {/* ── Top bar ─────────────────────────────────────────────────────── */}
      <header className="topbar">
        <div className="topbar-left">
          <h1>CodeDrive</h1>
          <div className="room-id-badge">
            <span>{roomId}</span>
            <button className="btn-ghost copy-btn" onClick={copyRoomId}>Copy</button>
          </div>
        </div>

        <div className="topbar-users">
          {userList.map(([sid, user]) => (
            <div key={sid} className="user-dot-wrap" title={user.name}>
              <span
                className="user-dot"
                style={{ backgroundColor: user.color }}
              />
              <span className="user-dot-name">{user.name}</span>
              {user.isHost && <span className="host-badge">HOST</span>}
            </div>
          ))}
        </div>

        <button className="btn-ghost" onClick={onLeave}>Leave</button>
      </header>

      {/* ── Pending requests panel (host only) ──────────────────────────── */}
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

      {/* ── Workspace ───────────────────────────────────────────────────── */}
      <div className="workspace">

        {/* Left panel */}
        <aside className="left-panel">
          <label className="field-label">
            Language
            <select
              value={language}
              onChange={handleLanguageChange}
              disabled={!isHost}
              title={isHost ? "" : "Only the host can change language"}
            >
              <option value="javascript">JavaScript</option>
              <option value="python">Python</option>
              <option value="java">Java</option>
              <option value="cpp">C++</option>
            </select>
          </label>
          {!isHost && (
            <p className="host-only-hint">Only the host can change language</p>
          )}

          <button
            className="btn-primary run-button"
            onClick={runCode}
            disabled={isRunning}
          >
            {isRunning ? "Running…" : "▶ Run Code"}
          </button>

          {/* Color legend */}
          <h2>Who's Here</h2>
          <div className="color-legend">
            {userList.map(([sid, user]) => (
              <div key={sid} className="legend-row">
                <span className="legend-dot" style={{ backgroundColor: user.color }} />
                <span className="legend-name">{user.name}</span>
                {user.isHost && <span className="legend-host">HOST</span>}
                {isHost && sid !== socket.id && (
                  <button className="btn-kick" onClick={() => kick(sid)}>Kick</button>
                )}
              </div>
            ))}
          </div>

          {/* Line ownership */}
          <h2 style={{ marginTop: 18 }}>Line Locks</h2>
          <div className="line-list">
            {Object.entries(lineLocks).length === 0 ? (
              <p className="no-locks">No lines being edited</p>
            ) : (
              Object.entries(lineLocks).map(([line, lock]) => (
                <div key={line} className="line-row">
                  <span>Line {line}</span>
                  <strong style={{ color: lock.color }}>{lock.userName}</strong>
                </div>
              ))
            )}
          </div>
        </aside>

        {/* Editor */}
        <section className="editor-panel">
          <Editor
            height="100%"
            theme="vs-dark"
            language={MONACO_LANG[language]}
            value={code}
            onChange={handleCodeChange}
            onMount={handleEditorDidMount}
            options={{
              minimap:   { enabled: false },
              fontSize:  14,
              wordWrap:  "on",
              scrollBeyondLastLine: false,
            }}
          />
        </section>

        {/* Right panel */}
        <aside className="right-panel">

          {/* Output */}
          <section className="output-box">
            <h2>Output</h2>
            <pre className="output-pre">
              {outputLines === null
                ? <span className="output-meta">Run your code to see output here.</span>
                : outputLines.map((line, i) => (
                    <span key={i} className={`output-line output-${line.type}`}>
                      {line.text}{"\n"}
                    </span>
                  ))
              }
            </pre>
          </section>

          {/* Chat */}
          <section className="chat-box">
            <h2>Room Chat</h2>
            <div className="messages">
              {messages.map((msg) => (
                <article key={msg.id}>
                  <strong style={{ color: users[msg.socketId]?.color ?? "#888" }}>
                    {msg.userName}
                  </strong>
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
          </section>

        </aside>
      </div>
    </div>
  );
}
