import React, { useEffect, useState } from "react";
import { socket } from "../socket.js";

// ─── CreateRoomScreen ─────────────────────────────────────────────────────────
// Host enters their name and creates a room.
// Server responds with roomId + passcode which are displayed with copy buttons.
// ─────────────────────────────────────────────────────────────────────────────

export function CreateRoomScreen({ onBack, onRoomCreated }) {
  const [hostName, setHostName]   = useState("");
  const [error, setError]         = useState("");
  const [loading, setLoading]     = useState(false);

  // Credentials shown after room is created
  const [created, setCreated]     = useState(null);
  // { roomId, passcode }

  useEffect(() => {
    socket.on("room:created", ({ roomId, passcode }) => {
      setLoading(false);
      setCreated({ roomId, passcode });
    });

    socket.on("room:error", ({ message }) => {
      setLoading(false);
      setError(message);
    });

    return () => {
      socket.off("room:created");
      socket.off("room:error");
    };
  }, []);

  function handleCreate() {
    const name = hostName.trim();
    if (!name) { setError("Please enter your name."); return; }
    setError("");
    setLoading(true);
    socket.emit("room:create", { hostName: name });
  }

  function handleEnterRoom() {
    if (!created) return;
    onRoomCreated({
      roomId:   created.roomId,
      passcode: created.passcode,
      userName: hostName.trim(),
    });
  }

  function copy(text) {
    navigator.clipboard.writeText(text).catch(() => {});
  }

  return (
    <div className="landing-shell">
      <div className="landing-card">

        <button className="btn-ghost back-btn" onClick={onBack}>← Back</button>
        <h2>Create a Room</h2>

        {!created ? (
          <>
            <div className="field">
              <label>Your name</label>
              <input
                value={hostName}
                onChange={(e) => setHostName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") handleCreate(); }}
                placeholder="e.g. Priya"
                autoFocus
              />
            </div>

            {error && <p className="field-error">{error}</p>}

            <button
              className="btn-primary landing-btn"
              onClick={handleCreate}
              disabled={loading}
            >
              {loading ? "Creating…" : "Create Room"}
            </button>
          </>
        ) : (
          <>
            <p className="entry-success">Room created! Share these with your team:</p>

            <div className="cred-row">
              <div className="cred-box">
                <span className="cred-label">Room ID</span>
                <span className="cred-value">{created.roomId}</span>
                <button className="btn-ghost copy-btn" onClick={() => copy(created.roomId)}>Copy</button>
              </div>
              <div className="cred-box">
                <span className="cred-label">Passcode</span>
                <span className="cred-value">{created.passcode}</span>
                <button className="btn-ghost copy-btn" onClick={() => copy(created.passcode)}>Copy</button>
              </div>
            </div>

            <button className="btn-primary landing-btn" onClick={handleEnterRoom}>
              Enter Room →
            </button>
          </>
        )}

      </div>
    </div>
  );
}

// ─── JoinRoomScreen ───────────────────────────────────────────────────────────
// Member enters Room ID, passcode, and their name.
// On success → parent transitions to WaitingScreen.
// ─────────────────────────────────────────────────────────────────────────────

export function JoinRoomScreen({ onBack, onJoinRequested, initialRoomId = "", initialPasscode = "" }) {
  const [roomId, setRoomId]     = useState(initialRoomId);
  const [passcode, setPasscode] = useState(initialPasscode);
  const [userName, setUserName] = useState("");
  const [error, setError]       = useState("");
  const [loading, setLoading]   = useState(false);

  useEffect(() => {
    socket.on("room:pending", () => {
      setLoading(false);
      onJoinRequested({ roomId: roomId.trim().toUpperCase(), userName: userName.trim() });
    });

    socket.on("room:error", ({ message }) => {
      setLoading(false);
      setError(message);
    });

    return () => {
      socket.off("room:pending");
      socket.off("room:error");
    };
  }, [roomId, userName]);

  function handleJoin() {
    const id   = roomId.trim().toUpperCase();
    const pass = passcode.trim().toUpperCase();
    const name = userName.trim();

    if (!id || !pass || !name) {
      setError("All three fields are required.");
      return;
    }

    setError("");
    setLoading(true);
    socket.emit("room:request_join", { roomId: id, passcode: pass, userName: name });
  }

  return (
    <div className="landing-shell">
      <div className="landing-card">

        <button className="btn-ghost back-btn" onClick={onBack}>← Back</button>
        <h2>Join a Room</h2>

        <div className="field">
          <label>Room ID</label>
          <input
            value={roomId}
            onChange={(e) => setRoomId(e.target.value.toUpperCase())}
            placeholder="e.g. XK92MA"
            autoFocus
          />
        </div>

        <div className="field">
          <label>Passcode</label>
          <input
            value={passcode}
            onChange={(e) => setPasscode(e.target.value.toUpperCase())}
            placeholder="e.g. A3F9"
          />
        </div>

        <div className="field">
          <label>Your name</label>
          <input
            value={userName}
            onChange={(e) => setUserName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") handleJoin(); }}
            placeholder="e.g. Alex"
          />
        </div>

        {error && <p className="field-error">{error}</p>}

        <button
          className="btn-primary landing-btn"
          onClick={handleJoin}
          disabled={loading}
        >
          {loading ? "Requesting…" : "Request to Join"}
        </button>

      </div>
    </div>
  );
}

// ─── WaitingScreen ────────────────────────────────────────────────────────────
// Shown after a join request is sent.
// App.jsx listens for room:joined / room:denied and transitions automatically.
// ─────────────────────────────────────────────────────────────────────────────

export function WaitingScreen({ roomId, userName, onBack }) {
  return (
    <div className="landing-shell">
      <div className="landing-card waiting-card">

        <div className="waiting-spinner" />

        <h2>Waiting for approval</h2>
        <p className="waiting-sub">
          <strong>{userName}</strong>, your request to join room{" "}
          <strong>{roomId}</strong> has been sent.
        </p>
        <p className="waiting-hint">
          The host will approve or deny your request shortly.
        </p>

        <button className="btn-ghost landing-btn" onClick={onBack}>
          Cancel
        </button>

      </div>
    </div>
  );
}
