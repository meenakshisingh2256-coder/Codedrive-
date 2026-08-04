import React from "react";

const API_URL = "http://localhost:4000";

export default function LoginScreen({ message }) {
  function handleGoogleSignIn() {
    window.location.href = `${API_URL}/auth/google`;
  }

  return (
    <div className="landing-shell">
      <div className="landing-card login-card">

        <div className="landing-logo">
          <h1>CodeDrive</h1>
          <p>Real-time collaborative coding rooms</p>
        </div>

        {message && <div className="landing-alert">{message}</div>}

        <button className="btn-google landing-btn" onClick={handleGoogleSignIn}>
          <span className="btn-google-icon" aria-hidden="true">G</span>
          Sign in with Google
        </button>

        <p className="landing-hint">
          Sign in to create projects, keep a dashboard of your rooms, and pick
          up right where you left off.
        </p>

      </div>
    </div>
  );
}
