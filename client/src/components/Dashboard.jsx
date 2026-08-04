// ─── Dashboard.jsx ────────────────────────────────────────────────────────────
// Signed-in landing page: lists the user's projects (owned or joined) and
// lets them spin up a new one. Project creation reuses the existing
// "room:create" socket event — the server links it to a project row for us.

import React, { useEffect, useState } from "react";
import { socket } from "../socket.js";

const API_URL = "http://localhost:4000";

function formatRelativeTime(unixSeconds) {
  if (!unixSeconds) return "never";
  const diffMs = Date.now() - unixSeconds * 1000;
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1)  return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(unixSeconds * 1000).toLocaleDateString();
}

function initials(name) {
  if (!name) return "?";
  return name.trim().split(/\s+/).slice(0, 2).map((p) => p[0]?.toUpperCase()).join("");
}

function Avatar({ name, avatar, className }) {
  return avatar
    ? <img className={className} src={avatar} alt={name} title={name} />
    : <span className={`${className} ${className}--fallback`} title={name}>{initials(name)}</span>;
}

export default function Dashboard({ user, onLogout, onOpenProject, onRoomCreated }) {
  const [projects, setProjects]         = useState([]);
  const [loading, setLoading]           = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newProjectName, setNewProjectName]   = useState("");
  const [creating, setCreating]         = useState(false);
  const [error, setError]               = useState("");
  const [copiedId, setCopiedId]         = useState(null);

  function loadProjects() {
    const token = localStorage.getItem("codedrive_token");
    if (!token) { setLoading(false); return; }
    setLoading(true);
    fetch(`${API_URL}/api/projects`, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => res.json())
      .then((data) => setProjects(data.projects ?? []))
      .catch(() => setProjects([]))
      .finally(() => setLoading(false));
  }

  useEffect(() => { loadProjects(); }, []);

  useEffect(() => {
    function handleCreated({ roomId, passcode }) {
      setCreating(false);
      setShowCreateModal(false);
      onRoomCreated({ roomId, passcode, userName: user.name });
    }
    function handleError({ message }) {
      setCreating(false);
      setError(message);
    }
    socket.on("room:created", handleCreated);
    socket.on("room:error", handleError);
    return () => {
      socket.off("room:created", handleCreated);
      socket.off("room:error", handleError);
    };
  }, [user, onRoomCreated]);

  function openCreateModal() {
    setNewProjectName("");
    setError("");
    setShowCreateModal(true);
  }

  function submitCreate() {
    const name = newProjectName.trim();
    if (!name) { setError("Project name is required."); return; }
    setError("");
    setCreating(true);
    socket.emit("room:create", { hostName: user.name, projectName: name });
  }

  function copyInviteLink(project) {
    const link = `${window.location.origin}?join=${project.roomId}&pass=${project.passcode}`;
    navigator.clipboard.writeText(link).catch(() => {});
    setCopiedId(project.id);
    setTimeout(() => setCopiedId((p) => (p === project.id ? null : p)), 1800);
  }

  return (
    <div className="dashboard-shell">
      <header className="dashboard-header">
        <h1 className="topbar-brand">CodeDrive</h1>
        <div className="dashboard-user">
          <Avatar name={user.name} avatar={user.avatar} className="dashboard-avatar" />
          <span className="dashboard-user-name">{user.name}</span>
          <button className="btn-ghost" onClick={onLogout}>Sign out</button>
        </div>
      </header>

      <div className="dashboard-body">
        <div className="dashboard-toolbar">
          <h2>My Projects</h2>
          <button className="btn-primary" onClick={openCreateModal}>+ New Project</button>
        </div>

        {loading ? (
          <p className="dashboard-empty-hint">Loading projects…</p>
        ) : projects.length === 0 ? (
          <div className="dashboard-empty">
            <p>No projects yet.</p>
            <p className="dashboard-empty-hint">Click "+ New Project" to create your first room.</p>
          </div>
        ) : (
          <div className="project-grid">
            {projects.map((project) => (
              <div key={project.id} className="project-card">
                <div className="project-card-top">
                  <span className="project-card-name">{project.name}</span>
                  <span className="project-card-lang">{project.detectedLanguage ?? "—"}</span>
                </div>

                <div className="project-card-meta">
                  <span>{project.fileCount} file{project.fileCount === 1 ? "" : "s"}</span>
                  <span className="project-card-dot">·</span>
                  <span>Edited {formatRelativeTime(project.lastEditedAt)}</span>
                </div>

                <div className="project-card-members">
                  {project.members.slice(0, 5).map((m) => (
                    <Avatar key={m.id} name={m.name} avatar={m.avatar} className="project-card-avatar" />
                  ))}
                  <span className="project-card-member-count">
                    {project.memberCount} member{project.memberCount === 1 ? "" : "s"}
                  </span>
                </div>

                <div className="project-card-actions">
                  <button className="btn-primary" onClick={() => onOpenProject(project)}>Open</button>
                  <button className="btn-secondary" onClick={() => copyInviteLink(project)}>
                    {copiedId === project.id ? "Copied!" : "Copy Invite Link"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {showCreateModal && (
        <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setShowCreateModal(false); }}>
          <div className="modal-box">
            <h3 className="modal-title">New Project</h3>
            <div className="field">
              <label>Project name</label>
              <input
                value={newProjectName}
                onChange={(e) => { setNewProjectName(e.target.value); setError(""); }}
                onKeyDown={(e) => { if (e.key === "Enter") submitCreate(); }}
                placeholder="e.g. Todo App"
                autoFocus
              />
            </div>
            {error && <p className="field-error">{error}</p>}
            <div className="modal-actions">
              <button className="btn-primary" onClick={submitCreate} disabled={creating}>
                {creating ? "Creating…" : "Create Project"}
              </button>
              <button className="btn-ghost" onClick={() => setShowCreateModal(false)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
