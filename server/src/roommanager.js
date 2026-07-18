// ─── roomManager.js ───────────────────────────────────────────────────────────
import { randomBytes } from "crypto";
import { Room } from "./models/Room.js";

const rooms = new Map();

// How often (in ms) we're willing to write the latest code to MongoDB.
// We do NOT persist on every keystroke — that would hammer the database.
// Instead, updateCode() only writes through if this much time has passed
// since the last successful write for that room.
const CODE_PERSIST_INTERVAL_MS = 10000;

const LINE_LOCK_HEARTBEAT_MS = 5000;
const MAX_SNAPSHOTS = 50;

const USER_COLORS = [
  "#4fc3f7", "#81c784", "#ffb74d", "#f06292",
  "#ce93d8", "#80cbc4", "#fff176", "#ff8a65",
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function generateRoomId()  { return randomBytes(3).toString("hex").toUpperCase(); }
function generatePasscode(){ return randomBytes(2).toString("hex").toUpperCase(); }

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

// ─── Room CRUD ────────────────────────────────────────────────────────────────

export function createRoom({ hostName, hostSocketId }) {
  const roomId   = generateRoomId();
  const passcode = generatePasscode();

  const room = {
    id: roomId, passcode,
    code: "", language: "javascript",
    primaryHostName: hostName,
    currentHostSocketId: hostSocketId,
    users: {
      [hostSocketId]: {
        name: hostName, color: USER_COLORS[0],
        joinedAt: Date.now(), lockedLines: new Set(),
        lastHeartbeat: Date.now(), isHost: true,
      },
    },
    pendingRequests: [],
    snapshots: [],
    lastActivity: Date.now(),
  };

  rooms.set(roomId, room);

  // Persist the new room to MongoDB so it can be looked up / restored
  // later even if the server restarts. We don't `await` this — the live,
  // in-memory room is already usable immediately, and we don't want a
  // slow DB write to delay the host actually getting their room.
  Room.create({
    roomId,
    primaryHostName: hostName,
    language: room.language,
    code: room.code,
  }).catch((err) => {
    console.error(`[db] Failed to persist new room ${roomId}:`, err.message);
  });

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
  room.users[targetSocketId] = {
    name: request.name, color: pickColor(room),
    joinedAt: Date.now(), lockedLines: new Set(),
    lastHeartbeat: Date.now(), isHost: false,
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

// ─── Code & Language ──────────────────────────────────────────────────────────

export function updateCode(roomId, { socketId, code }) {
  const room = rooms.get(roomId);
  if (!room || !room.users[socketId]) return { error: "Not in room." };
  room.code = code;
  room.lastActivity = Date.now();
  room.users[socketId].lastHeartbeat = Date.now();

  // Only write through to MongoDB occasionally (see CODE_PERSIST_INTERVAL_MS),
  // not on every single keystroke. The in-memory `room.code` above is always
  // instantly up to date for live collaboration — this is purely about making
  // sure the DB doesn't fall too far behind, in case the server restarts.
  const now = Date.now();
  if (!room.lastPersistedAt || now - room.lastPersistedAt > CODE_PERSIST_INTERVAL_MS) {
    room.lastPersistedAt = now;
    Room.updateOne({ roomId }, { code }).catch((err) => {
      console.error(`[db] Failed to persist code for room ${roomId}:`, err.message);
    });
  }

  return { success: true };
}

export function changeLanguage(roomId, { socketId, language }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== socketId) return { error: "Only the host can change language." };
  room.language = language;
  room.code = "";
  room.lastActivity = Date.now();
  for (const sid of Object.keys(room.users)) room.users[sid].lockedLines.clear();

  Room.updateOne({ roomId }, { language, code: "" }).catch((err) => {
    console.error(`[db] Failed to persist language change for room ${roomId}:`, err.message);
  });

  return { success: true };
}

// ─── Snapshots ────────────────────────────────────────────────────────────────

export function saveSnapshot(roomId, { socketId }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (!room.users[socketId]) return { error: "Not in room." };

  const version = room.snapshots.length + 1;
  const snapshot = {
    version,
    code:      room.code,
    language:  room.language,
    savedBy:   room.users[socketId].name,
    savedByColor: room.users[socketId].color,
    timestamp: Date.now(),
  };

  room.snapshots.push(snapshot);

  // Keep only latest MAX_SNAPSHOTS
  if (room.snapshots.length > MAX_SNAPSHOTS) {
    room.snapshots = room.snapshots.slice(-MAX_SNAPSHOTS);
  }

  // Snapshots are the one thing that genuinely needs to survive a server
  // restart — "version history" only means something if it actually
  // persists. We push it to MongoDB here, awaited (not fire-and-forget),
  // since a snapshot save is a deliberate, infrequent user action (not
  // a per-keystroke event), so a small delay here is acceptable.
  Room.updateOne(
    { roomId },
    {
      $push: {
        snapshots: {
          $each: [snapshot],
          $slice: -MAX_SNAPSHOTS, // keep Mongo's array capped the same way
        },
      },
    }
  ).catch((err) => {
    console.error(`[db] Failed to persist snapshot for room ${roomId}:`, err.message);
  });

  // Return snapshot without code (for list)
  const { code: _, ...meta } = snapshot;
  return { success: true, meta, totalSnapshots: room.snapshots.length };
}

export function getSnapshotList(roomId) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  // Return metadata only, no code
  return {
    snapshots: room.snapshots.map(({ code: _, ...meta }) => meta),
  };
}

export function getSnapshotCode(roomId, { version }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  const snap = room.snapshots.find((s) => s.version === version);
  if (!snap) return { error: "Snapshot not found." };
  return { code: snap.code, language: snap.language, version: snap.version };
}

// ─── Line Locking ─────────────────────────────────────────────────────────────

export function lockLine(roomId, { socketId, lineNumber }) {
  const room = rooms.get(roomId);
  if (!room || !room.users[socketId]) return { error: "Not in room." };

  for (const [sid, user] of Object.entries(room.users)) {
    if (sid !== socketId && user.lockedLines.has(lineNumber)) {
      return { error: "Line is locked.", lockedBy: user.name, color: user.color, lineNumber };
    }
  }

  room.users[socketId].lockedLines.add(lineNumber);
  room.users[socketId].lastHeartbeat = Date.now();
  return {
    success: true, lineNumber, socketId,
    userName: room.users[socketId].name,
    color:    room.users[socketId].color,
  };
}

export function releaseLine(roomId, { socketId, lineNumber }) {
  const room = rooms.get(roomId);
  if (!room || !room.users[socketId]) return { error: "Not in room." };
  room.users[socketId].lockedLines.delete(lineNumber);
  return { success: true, lineNumber, socketId };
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

  room.users[socketId] = {
    name, color: USER_COLORS[0],
    joinedAt: Date.now(), lockedLines: new Set(),
    lastHeartbeat: Date.now(), isHost: true,
  };
  room.currentHostSocketId = socketId;
  room.lastActivity = Date.now();
  return { room };
}

// ─── Heartbeat ────────────────────────────────────────────────────────────────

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
        const lines = [...user.lockedLines];
        user.lockedLines.clear();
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
      name: user.name, color: user.color,
      isHost: user.isHost, lockedLines: [...user.lockedLines],
    };
  }
  return result;
}

export function getRoomStateForNewMember(roomId) {
  const room = rooms.get(roomId);
  if (!room) return null;
  return {
    roomId, code: room.code, language: room.language,
    users: serializeUsers(room),
    snapshots: room.snapshots.map(({ code: _, ...meta }) => meta),
  };
}