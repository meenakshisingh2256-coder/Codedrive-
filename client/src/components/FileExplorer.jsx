// ─── FileExplorer.jsx ─────────────────────────────────────────────────────────
// Renders the nested file tree sidebar.
// Handles: click to open file, create file/folder, delete with host approval.

import React, { useState, useRef } from "react";
import { buildTree, iconForFile } from "../utils/fileTree.js";
import { socket } from "../socket.js";

export default function FileExplorer({
  files,        // flat { filename: { content, language } }
  activeFile,   // currently open filename
  roomId,
  isHost,
  userName,
  onFileClick,  // (filename) => void
  deleteRequests,      // [{ filename, requestedBy, socketId }] — host sees these
  onApproveDelete,     // (filename) => void — host approves
  onDenyDelete,        // (filename) => void — host denies
  userPresence = {},   // { socketId → filename } — who is viewing what
  users = {},          // { socketId → { name, color } }
}) {
  const [expanded, setExpanded]       = useState({}); // folderPath → bool
  const [creating, setCreating]       = useState(null); // { parentPath, type: "file"|"folder" }
  const [newName, setNewName]         = useState("");
  const [inputError, setInputError]   = useState("");
  const inputRef                      = useRef(null);

  const tree = buildTree(files);

  function toggleFolder(path) {
    setExpanded((p) => ({ ...p, [path]: !p[path] }));
  }

  function startCreate(parentPath, type) {
    setCreating({ parentPath, type });
    setNewName("");
    setInputError("");
    // auto-expand the parent folder
    if (parentPath) setExpanded((p) => ({ ...p, [parentPath]: true }));
    setTimeout(() => inputRef.current?.focus(), 50);
  }

  function submitCreate() {
    const name = newName.trim();
    if (!name) { setInputError("Name cannot be empty."); return; }
    if (name.includes("/") || name.includes("\\")) { setInputError("No slashes in names."); return; }

    const { parentPath, type } = creating;
    const fullPath = parentPath ? `${parentPath}/${name}` : name;

    if (type === "file") {
      socket.emit("file:create", { roomId, filename: fullPath });
    } else {
      // Folder = create a placeholder .gitkeep file inside it
      socket.emit("file:create", { roomId, filename: `${fullPath}/.gitkeep` });
    }

    setCreating(null);
    setNewName("");
  }

  function requestDelete(filename) {
    socket.emit("file:delete_request", { roomId, filename, requestedBy: userName });
  }

  // ─── Render a single node (recursive) ────────────────────────────────────
  function renderNode(node, depth = 0) {
    const indent = depth * 14;

    if (node.type === "folder") {
      const isOpen = expanded[node.path] ?? false;
      return (
        <div key={node.path}>
          <div
            className="ft-row ft-folder"
            style={{ paddingLeft: 10 + indent }}
            onClick={() => toggleFolder(node.path)}
          >
            <span className="ft-arrow">{isOpen ? "▾" : "▸"}</span>
            <span className="ft-folder-icon">📁</span>
            <span className="ft-name">{node.name}</span>
            <div className="ft-actions">
              <button className="ft-action-btn" title="New file here"
                onClick={(e) => { e.stopPropagation(); startCreate(node.path, "file"); }}>+F</button>
              <button className="ft-action-btn" title="New folder here"
                onClick={(e) => { e.stopPropagation(); startCreate(node.path, "folder"); }}>+D</button>
            </div>
          </div>

          {isOpen && (
            <div>
              {/* Inline create input inside this folder */}
              {creating?.parentPath === node.path && (
                <div className="ft-create-row" style={{ paddingLeft: 10 + indent + 14 }}>
                  <span>{creating.type === "file" ? "📄" : "📁"}</span>
                  <input
                    ref={inputRef}
                    className="ft-create-input"
                    value={newName}
                    onChange={(e) => { setNewName(e.target.value); setInputError(""); }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter")  submitCreate();
                      if (e.key === "Escape") setCreating(null);
                    }}
                    placeholder={creating.type === "file" ? "filename.js" : "foldername"}
                  />
                  {inputError && <span className="ft-create-error">{inputError}</span>}
                </div>
              )}
              {node.children.map((child) => renderNode(child, depth + 1))}
            </div>
          )}
        </div>
      );
    }

    // File node
    const isActive = node.path === activeFile;
    const ext      = node.name.split(".").pop()?.toUpperCase() ?? "";

    // Find users currently viewing this file
    const viewers = Object.entries(userPresence)
      .filter(([, fn]) => fn === node.path)
      .map(([sid]) => users[sid])
      .filter(Boolean);

    return (
      <div
        key={node.path}
        className={`ft-row ft-file${isActive ? " ft-file--active" : ""}`}
        style={{ paddingLeft: 10 + indent + 16 }}
        onClick={() => onFileClick(node.path)}
      >
        <span className="ft-file-ext">{ext.slice(0, 2)}</span>
        <span className="ft-name">{node.name}</span>
        {/* Presence dots — who is viewing this file */}
        {viewers.length > 0 && (
          <div className="ft-presence">
            {viewers.map((user) => (
              <span
                key={user.name}
                className="ft-presence-dot"
                style={{ background: user.color }}
                title={`${user.name} is here`}
              />
            ))}
          </div>
        )}
        <div className="ft-actions">
          <button
            className="ft-action-btn ft-delete-btn"
            title="Delete file"
            onClick={(e) => { e.stopPropagation(); requestDelete(node.path); }}
          >✕</button>
        </div>
      </div>
    );
  }

  return (
    <div className="file-explorer">

      {/* Header */}
      <div className="ft-header">
        <span className="ft-header-title">FILES</span>
        <div className="ft-header-actions">
          <button className="ft-action-btn" title="New file" onClick={() => startCreate("", "file")}>+F</button>
          <button className="ft-action-btn" title="New folder" onClick={() => startCreate("", "folder")}>+D</button>
        </div>
      </div>

      {/* Root-level create input */}
      {creating?.parentPath === "" && (
        <div className="ft-create-row" style={{ paddingLeft: 10 }}>
          <span>{creating.type === "file" ? "📄" : "📁"}</span>
          <input
            ref={inputRef}
            className="ft-create-input"
            value={newName}
            onChange={(e) => { setNewName(e.target.value); setInputError(""); }}
            onKeyDown={(e) => {
              if (e.key === "Enter")  submitCreate();
              if (e.key === "Escape") setCreating(null);
            }}
            placeholder={creating.type === "file" ? "filename.js" : "foldername"}
          />
          {inputError && <span className="ft-create-error">{inputError}</span>}
        </div>
      )}

      {/* File tree */}
      <div className="ft-tree">
        {tree.map((node) => renderNode(node, 0))}
      </div>

      {/* Delete approval panel (host only) */}
      {isHost && deleteRequests.length > 0 && (
        <div className="ft-delete-requests">
          <p className="ft-delete-requests-title">🗑 Delete Requests</p>
          {deleteRequests.map((req) => (
            <div key={req.filename} className="ft-delete-req-row">
              <div className="ft-delete-req-info">
                <span className="ft-delete-req-name">{req.filename}</span>
                <span className="ft-delete-req-by">by {req.requestedBy}</span>
              </div>
              <button className="btn-approve" onClick={() => onApproveDelete(req.filename)}>Allow</button>
              <button className="btn-deny"    onClick={() => onDenyDelete(req.filename)}>Deny</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
