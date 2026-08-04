// ─── db.js ───────────────────────────────────────────────────────────────────
// SQLite database setup using better-sqlite3.
// No server, no internet, no credentials needed — just a local file.
// Database file is created automatically at server/codedrive.db

import Database from "better-sqlite3";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH   = path.join(__dirname, "..", "codedrive.db");

let db = null;

export function getDB() {
  return db;
}

export async function connectDB() {
  try {
    db = new Database(DB_PATH);

    // Enable WAL mode for better performance
    db.pragma("journal_mode = WAL");

    // Create rooms table
    db.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        roomId          TEXT PRIMARY KEY,
        passcode        TEXT NOT NULL,
        primaryHostName TEXT NOT NULL,
        files           TEXT NOT NULL DEFAULT '{}',
        snapshots       TEXT NOT NULL DEFAULT '[]',
        createdAt       INTEGER NOT NULL DEFAULT (unixepoch()),
        updatedAt       INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);

    // Create users table (Google OAuth accounts)
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id        INTEGER PRIMARY KEY,
        googleId  TEXT UNIQUE,
        name      TEXT,
        email     TEXT,
        avatar    TEXT,
        createdAt INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);

    // Create projects table (a project wraps a room with ownership + metadata)
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id               INTEGER PRIMARY KEY,
        name             TEXT,
        roomId           TEXT,
        passcode         TEXT,
        ownerId          INTEGER,
        detectedLanguage TEXT,
        lastEditedAt     INTEGER NOT NULL DEFAULT (unixepoch()),
        createdAt        INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);

    // Create project_members table (collaborators who joined a project's room)
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_members (
        id        INTEGER PRIMARY KEY,
        projectId INTEGER,
        userId    INTEGER,
        role      TEXT,
        joinedAt  INTEGER NOT NULL DEFAULT (unixepoch())
      )
    `);

    console.log("[db] SQLite connected —", DB_PATH);
  } catch (error) {
    console.error("[db] SQLite error:", error.message);
    // Don't exit — app works in-memory even without DB
  }
}

// ─── Room operations ──────────────────────────────────────────────────────────

export function dbCreateRoom({ roomId, passcode, primaryHostName, files }) {
  if (!db) return;
  try {
    db.prepare(`
      INSERT OR IGNORE INTO rooms (roomId, passcode, primaryHostName, files, snapshots)
      VALUES (?, ?, ?, ?, '[]')
    `).run(roomId, passcode, primaryHostName, JSON.stringify(files));
  } catch (err) {
    console.error("[db] Failed to create room:", err.message);
  }
}

export function dbUpdateFiles(roomId, files) {
  if (!db) return;
  try {
    db.prepare(`
      UPDATE rooms SET files = ?, updatedAt = unixepoch() WHERE roomId = ?
    `).run(JSON.stringify(files), roomId);
  } catch (err) {
    console.error("[db] Failed to update files:", err.message);
  }
}

export function dbAddSnapshot(roomId, snapshot) {
  if (!db) return;
  try {
    const row = db.prepare("SELECT snapshots FROM rooms WHERE roomId = ?").get(roomId);
    if (!row) return;
    const snapshots = JSON.parse(row.snapshots ?? "[]");
    snapshots.push(snapshot);
    // Keep only last 50
    const trimmed = snapshots.slice(-50);
    db.prepare(`
      UPDATE rooms SET snapshots = ?, updatedAt = unixepoch() WHERE roomId = ?
    `).run(JSON.stringify(trimmed), roomId);
  } catch (err) {
    console.error("[db] Failed to add snapshot:", err.message);
  }
}

export function dbGetAllRooms() {
  if (!db) return [];
  try {
    return db.prepare("SELECT * FROM rooms").all();
  } catch (err) {
    console.error("[db] Failed to get rooms:", err.message);
    return [];
  }
}

// ─── User operations ──────────────────────────────────────────────────────────

export function dbCreateUser({ googleId, name, email, avatar }) {
  if (!db) return null;
  try {
    const result = db.prepare(`
      INSERT INTO users (googleId, name, email, avatar, createdAt)
      VALUES (?, ?, ?, ?, unixepoch())
    `).run(googleId, name ?? null, email ?? null, avatar ?? null);
    return dbFindUserById(result.lastInsertRowid);
  } catch (err) {
    console.error("[db] Failed to create user:", err.message);
    return null;
  }
}

export function dbFindUserByGoogleId(googleId) {
  if (!db) return null;
  try {
    return db.prepare("SELECT * FROM users WHERE googleId = ?").get(googleId) ?? null;
  } catch (err) {
    console.error("[db] Failed to find user by googleId:", err.message);
    return null;
  }
}

export function dbFindUserById(id) {
  if (!db) return null;
  try {
    return db.prepare("SELECT * FROM users WHERE id = ?").get(id) ?? null;
  } catch (err) {
    console.error("[db] Failed to find user by id:", err.message);
    return null;
  }
}

// ─── Project operations ───────────────────────────────────────────────────────

export function dbCreateProject({ name, roomId, passcode, ownerId }) {
  if (!db) return null;
  try {
    const result = db.prepare(`
      INSERT INTO projects (name, roomId, passcode, ownerId, detectedLanguage, lastEditedAt, createdAt)
      VALUES (?, ?, ?, ?, NULL, unixepoch(), unixepoch())
    `).run(name, roomId, passcode, ownerId);
    return db.prepare("SELECT * FROM projects WHERE id = ?").get(result.lastInsertRowid);
  } catch (err) {
    console.error("[db] Failed to create project:", err.message);
    return null;
  }
}

// Needed to resolve a project when a socket event only carries a roomId
// (e.g. room:approve) — not part of the originally-requested function list,
// but required to implement project-membership tracking on join/approve.
export function dbFindProjectByRoomId(roomId) {
  if (!db) return null;
  try {
    return db.prepare("SELECT * FROM projects WHERE roomId = ?").get(roomId) ?? null;
  } catch (err) {
    console.error("[db] Failed to find project by roomId:", err.message);
    return null;
  }
}

export function dbAddProjectMember({ projectId, userId, role }) {
  if (!db) return;
  try {
    const exists = db.prepare(
      "SELECT id FROM project_members WHERE projectId = ? AND userId = ?"
    ).get(projectId, userId);
    if (exists) return;
    db.prepare(`
      INSERT INTO project_members (projectId, userId, role, joinedAt)
      VALUES (?, ?, ?, unixepoch())
    `).run(projectId, userId, role ?? "member");
  } catch (err) {
    console.error("[db] Failed to add project member:", err.message);
  }
}

export function dbUpdateProjectLastEdited(roomId) {
  if (!db) return;
  try {
    db.prepare(`
      UPDATE projects SET lastEditedAt = unixepoch() WHERE roomId = ?
    `).run(roomId);
  } catch (err) {
    console.error("[db] Failed to update project lastEditedAt:", err.message);
  }
}

// Projects the user owns OR is a member of, with memberCount and fileCount
// computed at query time (fileCount is derived from the room's live files
// JSON rather than stored/maintained separately).
export function dbGetUserProjects(userId) {
  if (!db) return [];
  try {
    const projects = db.prepare(`
      SELECT p.* FROM projects p
      WHERE p.ownerId = ?
         OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.projectId = p.id AND pm.userId = ?)
      ORDER BY p.lastEditedAt DESC
    `).all(userId, userId);

    const memberStmt = db.prepare(`
      SELECT u.id, u.name, u.avatar, 'member' as role
      FROM project_members pm JOIN users u ON u.id = pm.userId
      WHERE pm.projectId = ?
    `);
    const roomStmt = db.prepare("SELECT files FROM rooms WHERE roomId = ?");

    return projects.map((project) => {
      const owner  = dbFindUserById(project.ownerId);
      const others = memberStmt.all(project.id);
      const members = owner
        ? [{ id: owner.id, name: owner.name, avatar: owner.avatar, role: "owner" }, ...others]
        : others;

      const roomRow = roomStmt.get(project.roomId);
      let fileCount = 0;
      if (roomRow?.files) {
        try { fileCount = Object.keys(JSON.parse(roomRow.files)).length; } catch { /* ignore malformed files JSON */ }
      }

      return { ...project, members, memberCount: members.length, fileCount };
    });
  } catch (err) {
    console.error("[db] Failed to get user projects:", err.message);
    return [];
  }
}
