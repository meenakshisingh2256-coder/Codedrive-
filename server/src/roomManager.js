// ─── roomManager.js ───────────────────────────────────────────────────────────
import { randomBytes } from "crypto";
import { dbCreateRoom, dbUpdateFiles, dbAddSnapshot, dbGetAllRooms, dbUpdateProjectLastEdited } from "./db.js";

const rooms = new Map();

const FILE_PERSIST_INTERVAL_MS = 10000; // write to DB at most every 10s per room
const LINE_LOCK_HEARTBEAT_MS   = 5000;
const MAX_SNAPSHOTS            = 50;

const USER_COLORS = [
  "#4fc3f7", "#81c784", "#ffb74d", "#f06292",
  "#ce93d8", "#80cbc4", "#fff176", "#ff8a65",
];

// ─── Language detection from file extension ───────────────────────────────────
const EXT_TO_LANG = {
  js:   "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript",
  py:   "python",
  java: "java",
  cpp:  "cpp", cc: "cpp", cxx: "cpp", h: "cpp",
  c:    "c",
  cs:   "csharp",
  html: "html", htm: "html",
  css:  "css",
  json: "json",
  md:   "markdown",
  sql:  "sql",
  sh:   "shell",
  rs:   "rust",
  go:   "go",
  php:  "php",
  rb:   "ruby",
  kt:   "kotlin",
  swift:"swift",
};

export function langFromFilename(filename) {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return EXT_TO_LANG[ext] ?? "plaintext";
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function generateRoomId()   { return randomBytes(3).toString("hex").toUpperCase(); }
function generatePasscode() { return randomBytes(2).toString("hex").toUpperCase(); }

function pickColor(room) {
  const used = Object.values(room.users).map((u) => u.color);
  return USER_COLORS.find((c) => !used.includes(c))
    ?? USER_COLORS[Object.keys(room.users).length % USER_COLORS.length];
}

function getOldestMember(room) {
  let oldest = null;
  for (const [sid, user] of Object.entries(room.users)) {
    if (sid === room.currentHostSocketId) continue;
    if (!oldest || user.joinedAt < room.users[oldest].joinedAt) oldest = sid;
  }
  return oldest;
}

// Sanitize a filename — no path traversal, no empty names
function sanitizePath(filename) {
  if (!filename || typeof filename !== "string") return null;
  const clean = filename.replace(/\\/g, "/").replace(/\.\.+/g, "").replace(/^\/+/, "").trim();
  if (!clean || clean.length > 200) return null;
  return clean;
}

// ─── Room restoration ─────────────────────────────────────────────────────────

export async function restoreRoomsFromDB() {
  try {
    const allRooms = dbGetAllRooms();
    for (const dbRoom of allRooms) {
      const files     = JSON.parse(dbRoom.files     ?? "{}");
      const snapshots = JSON.parse(dbRoom.snapshots ?? "[]");

      rooms.set(dbRoom.roomId, {
        id:                  dbRoom.roomId,
        passcode:            dbRoom.passcode,
        primaryHostName:     dbRoom.primaryHostName,
        currentHostSocketId: null,
        files,
        snapshots,
        users:               {},
        pendingRequests:     [],
        lastActivity:        Date.now(),
        lastPersistedAt:     Date.now(),
      });
    }
    console.log(`[db] Restored ${allRooms.length} room(s) from SQLite`);
  } catch (err) {
    console.error("[db] Failed to restore rooms:", err.message);
  }
}

// ─── Room CRUD ────────────────────────────────────────────────────────────────

export function createRoom({ hostName, hostSocketId }) {
  const roomId   = generateRoomId();
  const passcode = generatePasscode();

  const defaultFile = "main.js";
  const files = {
    [defaultFile]: { content: "", language: "javascript" },
  };

  const room = {
    id:                  roomId,
    passcode,
    primaryHostName:     hostName,
    currentHostSocketId: hostSocketId,
    files,
    users: {
      [hostSocketId]: {
        name:          hostName,
        color:         USER_COLORS[0],
        joinedAt:      Date.now(),
        lockedLines:   new Set(),   // keyed as "filename::lineNumber"
        lastHeartbeat: Date.now(),
        isHost:        true,
        activeFile:    defaultFile,
      },
    },
    pendingRequests: [],
    snapshots:       [],
    lastActivity:    Date.now(),
    lastPersistedAt: 0,
  };

  rooms.set(roomId, room);

  // Persist to SQLite
  dbCreateRoom({ roomId, passcode, primaryHostName: hostName, files });

  return { room, roomId, passcode };
}

export function validateRoomEntry(roomId, passcode) {
  const room = rooms.get(roomId);
  if (!room)                      return { error: "Room not found." };
  if (room.passcode !== passcode) return { error: "Wrong passcode." };
  return { room };
}

export function addPendingRequest(roomId, { socketId, name }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.pendingRequests.find((r) => r.socketId === socketId)) return { error: "Request already pending." };
  if (room.users[socketId]) return { error: "Already in room." };
  const request = { socketId, name, requestedAt: Date.now() };
  room.pendingRequests.push(request);
  room.lastActivity = Date.now();
  return { request };
}

export function approveRequest(roomId, { hostSocketId, targetSocketId }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== hostSocketId) return { error: "Only the host can approve." };
  const idx = room.pendingRequests.findIndex((r) => r.socketId === targetSocketId);
  if (idx === -1) return { error: "Request not found." };
  const [request] = room.pendingRequests.splice(idx, 1);
  const defaultFile = Object.keys(room.files)[0] ?? "main.js";
  room.users[targetSocketId] = {
    name:          request.name,
    color:         pickColor(room),
    joinedAt:      Date.now(),
    lockedLines:   new Set(),
    lastHeartbeat: Date.now(),
    isHost:        false,
    activeFile:    defaultFile,
  };
  room.lastActivity = Date.now();
  return { user: room.users[targetSocketId], room };
}

export function denyRequest(roomId, { hostSocketId, targetSocketId }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== hostSocketId) return { error: "Only the host can deny." };
  const idx = room.pendingRequests.findIndex((r) => r.socketId === targetSocketId);
  if (idx === -1) return { error: "Request not found." };
  room.pendingRequests.splice(idx, 1);
  return { success: true };
}

export function kickMember(roomId, { hostSocketId, targetSocketId }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== hostSocketId) return { error: "Only the host can kick." };
  if (targetSocketId === hostSocketId) return { error: "Host cannot kick themselves." };
  const kickedUser = room.users[targetSocketId];
  if (!kickedUser) return { error: "User not in room." };
  room.users[targetSocketId].lockedLines.clear();
  delete room.users[targetSocketId];
  room.lastActivity = Date.now();
  return { kickedUser };
}

// ─── File operations ──────────────────────────────────────────────────────────

export function createFile(roomId, { socketId, filename }) {
  const room = rooms.get(roomId);
  if (!room)                 return { error: "Room not found." };
  if (!room.users[socketId]) return { error: "Not in room." };

  const clean = sanitizePath(filename);
  if (!clean) return { error: "Invalid filename." };
  if (room.files[clean]) return { error: "File already exists." };

  const language = langFromFilename(clean);
  room.files[clean] = { content: "", language };
  room.lastActivity = Date.now();

  persistFiles(roomId, room);
  return { success: true, filename: clean, language };
}

export function deleteFile(roomId, { socketId, filename }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== socketId) return { error: "Only the host can delete files." };

  if (!room.files[filename]) return { error: "File not found." };
  if (Object.keys(room.files).length === 1) return { error: "Cannot delete the only file." };

  delete room.files[filename];
  room.lastActivity = Date.now();

  // Release any locks on this file
  for (const user of Object.values(room.users)) {
    for (const key of [...user.lockedLines]) {
      if (key.startsWith(filename + "::")) user.lockedLines.delete(key);
    }
  }

  persistFiles(roomId, room);
  return { success: true, filename };
}

export function renameFile(roomId, { socketId, oldName, newName }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== socketId) return { error: "Only the host can rename files." };

  const cleanNew = sanitizePath(newName);
  if (!cleanNew) return { error: "Invalid filename." };
  if (!room.files[oldName]) return { error: "File not found." };
  if (room.files[cleanNew]) return { error: "A file with that name already exists." };

  // Copy content to new key, delete old
  room.files[cleanNew] = {
    ...room.files[oldName],
    language: langFromFilename(cleanNew),
  };
  delete room.files[oldName];

  // Fix locks
  for (const user of Object.values(room.users)) {
    for (const key of [...user.lockedLines]) {
      if (key.startsWith(oldName + "::")) {
        const lineNum = key.split("::")[1];
        user.lockedLines.delete(key);
        user.lockedLines.add(`${cleanNew}::${lineNum}`);
      }
    }
    if (user.activeFile === oldName) user.activeFile = cleanNew;
  }

  room.lastActivity = Date.now();
  persistFiles(roomId, room);
  return { success: true, oldName, newName: cleanNew };
}

// ─── File content update ──────────────────────────────────────────────────────

export function updateFile(roomId, { socketId, filename, content }) {
  const room = rooms.get(roomId);
  if (!room || !room.users[socketId]) return { error: "Not in room." };
  if (!room.files[filename]) return { error: "File not found." };

  room.files[filename].content = content;
  room.lastActivity = Date.now();
  room.users[socketId].lastHeartbeat = Date.now();

  // Throttled DB write
  const now = Date.now();
  if (!room.lastPersistedAt || now - room.lastPersistedAt > FILE_PERSIST_INTERVAL_MS) {
    room.lastPersistedAt = now;
    persistFiles(roomId, room);
  }

  return { success: true };
}

// Shared helper — writes current files to SQLite
function persistFiles(roomId, room) {
  dbUpdateFiles(roomId, room.files);
  // No-op if this room has no linked project (e.g. anonymous/legacy rooms)
  dbUpdateProjectLastEdited(roomId);
}

// ─── Snapshots ────────────────────────────────────────────────────────────────

export function saveSnapshot(roomId, { socketId }) {
  const room = rooms.get(roomId);
  if (!room)                 return { error: "Room not found." };
  if (!room.users[socketId]) return { error: "Not in room." };

  const version = room.snapshots.length + 1;

  // Snapshot stores all file contents at this moment
  const filesSnapshot = {};
  for (const [filename, file] of Object.entries(room.files)) {
    filesSnapshot[filename] = file.content;
  }

  const snapshot = {
    version,
    files:        filesSnapshot,
    savedBy:      room.users[socketId].name,
    savedByColor: room.users[socketId].color,
    timestamp:    Date.now(),
  };

  room.snapshots.push(snapshot);
  if (room.snapshots.length > MAX_SNAPSHOTS) {
    room.snapshots = room.snapshots.slice(-MAX_SNAPSHOTS);
  }

  // Persist snapshot to SQLite
  dbAddSnapshot(roomId, snapshot);

  const { files: _, ...meta } = snapshot;
  return { success: true, meta, totalSnapshots: room.snapshots.length };
}

export function getSnapshotList(roomId) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  return {
    snapshots: room.snapshots.map(({ files: _, ...meta }) => meta),
  };
}

export function getSnapshotFiles(roomId, { version }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  const snap = room.snapshots.find((s) => s.version === version);
  if (!snap) return { error: "Snapshot not found." };
  return { files: snap.files, version: snap.version };
}

// ─── Line Locking (now per-file) ──────────────────────────────────────────────
// Lock key format: "filename::lineNumber"

export function lockLine(roomId, { socketId, filename, lineNumber }) {
  const room = rooms.get(roomId);
  if (!room || !room.users[socketId]) return { error: "Not in room." };

  const lockKey = `${filename}::${lineNumber}`;

  // Line locking is now visual only (courtesy indicator, not a blocker)
  // Multiple people can be on the same line simultaneously
  room.users[socketId].lockedLines.add(lockKey);
  room.users[socketId].lastHeartbeat = Date.now();
  return {
    success:  true, lineNumber, filename, socketId,
    userName: room.users[socketId].name,
    color:    room.users[socketId].color,
  };
}

export function releaseLine(roomId, { socketId, filename, lineNumber }) {
  const room = rooms.get(roomId);
  if (!room || !room.users[socketId]) return { error: "Not in room." };
  room.users[socketId].lockedLines.delete(`${filename}::${lineNumber}`);
  return { success: true, lineNumber, filename, socketId };
}



// ─── Restore Snapshot ─────────────────────────────────────────────────────────

export function restoreSnapshot(roomId, { version }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };

  const snap = room.snapshots.find((s) => s.version === version);
  if (!snap) return { error: "Snapshot not found." };

  // Build files object from snapshot
  const restoredFiles = {};
  for (const [filename, content] of Object.entries(snap.files)) {
    restoredFiles[filename] = {
      content,
      language: langFromFilename(filename),
    };
  }

  // Replace room files
  room.files = restoredFiles;

  // Clear line locks
  for (const user of Object.values(room.users)) {
    user.lockedLines.clear();
    user.activeFile = Object.keys(room.files)[0] ?? "main.js";
  }

  room.lastActivity = Date.now();
  persistFiles(roomId, room);

  return { success: true, files: restoredFiles, version };
}

// ─── Load files from ZIP into room ───────────────────────────────────────────

export function loadFilesIntoRoom(roomId, newFiles) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };

  // Replace entire file tree
  room.files = {};
  for (const [filename, fileData] of Object.entries(newFiles)) {
    room.files[filename] = {
      content:  fileData.content  ?? "",
      language: fileData.language ?? langFromFilename(filename),
    };
  }

  // Clear all line locks since files changed
  for (const user of Object.values(room.users)) {
    user.lockedLines.clear();
    // Reset active file to first available file
    user.activeFile = Object.keys(room.files)[0] ?? "main.js";
  }

  room.lastActivity = Date.now();
  persistFiles(roomId, room);
  return { success: true, files: room.files };
}

// ─── Disconnect ───────────────────────────────────────────────────────────────

export function handleDisconnect(socketId) {
  let targetRoom = null, targetRoomId = null;

  for (const [roomId, room] of rooms.entries()) {
    if (room.users[socketId]) { targetRoom = room; targetRoomId = roomId; break; }
    const idx = room.pendingRequests.findIndex((r) => r.socketId === socketId);
    if (idx !== -1) room.pendingRequests.splice(idx, 1);
  }

  if (!targetRoom) return { error: "Socket not in any room." };

  const userLeft = targetRoom.users[socketId];
  const wasHost  = targetRoom.currentHostSocketId === socketId;

  targetRoom.users[socketId].lockedLines.clear();
  delete targetRoom.users[socketId];
  targetRoom.lastActivity = Date.now();

  let newHostSocketId = null;
  if (wasHost) {
    newHostSocketId = getOldestMember(targetRoom);
    if (newHostSocketId) {
      targetRoom.currentHostSocketId = newHostSocketId;
      targetRoom.users[newHostSocketId].isHost = true;
    } else {
      targetRoom.currentHostSocketId = null;
    }
  }

  return {
    room: targetRoom, roomId: targetRoomId,
    wasHost, newHostSocketId, userLeft,
    isEmpty: Object.keys(targetRoom.users).length === 0,
  };
}

export function primaryHostRejoin(roomId, { socketId, name }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.primaryHostName !== name) return { error: "You are not the primary host." };

  if (room.currentHostSocketId && room.users[room.currentHostSocketId]) {
    room.users[room.currentHostSocketId].isHost = false;
  }

  const defaultFile = Object.keys(room.files)[0] ?? "main.js";
  room.users[socketId] = {
    name, color: USER_COLORS[0],
    joinedAt: Date.now(), lockedLines: new Set(),
    lastHeartbeat: Date.now(), isHost: true, activeFile: defaultFile,
  };
  room.currentHostSocketId = socketId;
  room.lastActivity = Date.now();
  return { room };
}

// ─── Heartbeat & stale locks ──────────────────────────────────────────────────

export function updateHeartbeat(roomId, socketId) {
  const room = rooms.get(roomId);
  if (room?.users[socketId]) room.users[socketId].lastHeartbeat = Date.now();
}

export function checkStaleLocks() {
  const releases = [];
  const now = Date.now();
  for (const [roomId, room] of rooms.entries()) {
    for (const [socketId, user] of Object.entries(room.users)) {
      if (!user.lockedLines.size) continue;
      if (now - user.lastHeartbeat > LINE_LOCK_HEARTBEAT_MS * 2) {
        const keys = [...user.lockedLines];
        user.lockedLines.clear();
        // Parse keys back into { filename, lineNumber }
        const lines = keys.map((k) => {
          const [filename, lineNumber] = k.split("::");
          return { filename, lineNumber: Number(lineNumber) };
        });
        releases.push({ roomId, socketId, lines });
      }
    }
  }
  return releases;
}

// ─── Read helpers ─────────────────────────────────────────────────────────────

export function getRoom(roomId) { return rooms.get(roomId) ?? null; }

export function serializeUsers(room) {
  const result = {};
  for (const [sid, user] of Object.entries(room.users)) {
    result[sid] = {
      name:        user.name,
      color:       user.color,
      isHost:      user.isHost,
      activeFile:  user.activeFile,
      lockedLines: [...user.lockedLines],
    };
  }
  return result;
}

export function getRoomStateForNewMember(roomId) {
  const room = rooms.get(roomId);
  if (!room) return null;
  return {
    roomId,
    files:     room.files,
    users:     serializeUsers(room),
    snapshots: room.snapshots.map(({ files: _, ...meta }) => meta),
  };
}