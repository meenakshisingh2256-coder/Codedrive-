import React from "react";

export default function LandingScreen({ message, onCreate, onJoin }) {
  return (
    <div className="landing-shell">
      <div className="landing-card">

        <div className="landing-logo">
          <h1>CodeDrive</h1>
          <p>Real-time collaborative coding rooms</p>
        </div>

        {/* Shown after being kicked or denied */}
        {message && (
          <div className="landing-alert">
            {message}
          </div>
        )}

        <div className="landing-actions">
          <button className="btn-primary landing-btn" onClick={onCreate}>
            Create a Room
          </button>
          <button className="btn-secondary landing-btn" onClick={onJoin}>
            Join a Room
          </button>
        </div>

        <p className="landing-hint">
          Create a room to get a shareable Room ID and passcode, or join an
          existing room with credentials from the host.
        </p>

      </div>
    </div>
  );
}
