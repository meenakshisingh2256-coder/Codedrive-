// ─── roomManager.js ──────────────────────────────────────────────────────────
// Pure room state logic. No socket.io imports here — this file only manages
// the rooms Map and exposes functions the socket layer (index.js) calls.
// ─────────────────────────────────────────────────────────────────────────────

import { randomBytes } from "crypto";

// ─── In-memory store ──────────────────────────────────────────────────────────
// rooms Map: roomId → roomObject
const rooms = new Map();

// ─── Constants ────────────────────────────────────────────────────────────────
const ROOM_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const LINE_LOCK_HEARTBEAT_MS = 5000;          // 5 seconds before auto-release

// Colors assigned to users in order, cycling if more than 8 users
const USER_COLORS = [
  "#4fc3f7", // light blue
  "#81c784", // green
  "#ffb74d", // orange
  "#f06292", // pink
  "#ce93d8", // purple
  "#80cbc4", // teal
  "#fff176", // yellow
  "#ff8a65", // deep orange
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function generateRoomId() {
  // e.g. "XK92MA"
  return randomBytes(3).toString("hex").toUpperCase();
}

function generatePasscode() {
  // e.g. "A3F9"  — short, easy to read aloud
  return randomBytes(2).toString("hex").toUpperCase();
}

function pickColor(room) {
  const usedColors = Object.values(room.users).map((u) => u.color);
  const free = USER_COLORS.find((c) => !usedColors.includes(c));
  // If all colors used (>8 users), cycle from beginning
  return free ?? USER_COLORS[Object.keys(room.users).length % USER_COLORS.length];
}

function getOldestMember(room) {
  // Users are stored with a joinedAt timestamp — find earliest non-host
  let oldest = null;
  for (const [socketId, user] of Object.entries(room.users)) {
    if (socketId === room.currentHostSocketId) continue;
    if (!oldest || user.joinedAt < room.users[oldest].joinedAt) {
      oldest = socketId;
    }
  }
  return oldest;
}

// ─── Room CRUD ────────────────────────────────────────────────────────────────

/**
 * Creates a new room and returns it.
 * Called when a host clicks "Create Room".
 */
export function createRoom({ hostName, hostSocketId }) {
  const roomId   = generateRoomId();
  const passcode = generatePasscode();

  const room = {
    id:                   roomId,
    passcode,
    code:                 "",
    language:             "javascript",

    // Primary host never changes — even if they disconnect and rejoin
    primaryHostName:      hostName,
    // Current host socket id changes when primary host disconnects/reconnects
    currentHostSocketId:  hostSocketId,

    // socketId → { name, color, joinedAt, lockedLines: Set, lastHeartbeat }
    users: {
      [hostSocketId]: {
        name:          hostName,
        color:         USER_COLORS[0],
        joinedAt:      Date.now(),
        lockedLines:   new Set(),
        lastHeartbeat: Date.now(),
        isHost:        true,
      },
    },

    // Waiting room — array of { socketId, name, requestedAt }
    pendingRequests: [],

    lastActivity: Date.now(),
  };

  rooms.set(roomId, room);
  return { room, roomId, passcode };
}

/**
 * Looks up a room by ID and validates the passcode.
 * Returns { error } or { room }.
 */
export function validateRoomEntry(roomId, passcode) {
  const room = rooms.get(roomId);
  if (!room)                        return { error: "Room not found." };
  if (room.passcode !== passcode)   return { error: "Wrong passcode." };
  return { room };
}

/**
 * Adds a join request to the pending queue.
 * Returns { error } or { request }.
 */
export function addPendingRequest(roomId, { socketId, name }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };

  // Reject duplicate requests from same socket
  const already = room.pendingRequests.find((r) => r.socketId === socketId);
  if (already)  return { error: "Request already pending." };

  // Reject if already in room
  if (room.users[socketId]) return { error: "Already in room." };

  const request = { socketId, name, requestedAt: Date.now() };
  room.pendingRequests.push(request);
  room.lastActivity = Date.now();

  return { request };
}

/**
 * Host approves a pending request.
 * Moves the user from pendingRequests into users.
 * Returns { error } or { user, room }.
 */
export function approveRequest(roomId, { hostSocketId, targetSocketId }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== hostSocketId) return { error: "Only the host can approve." };

  const reqIndex = room.pendingRequests.findIndex((r) => r.socketId === targetSocketId);
  if (reqIndex === -1) return { error: "Request not found." };

  const [request] = room.pendingRequests.splice(reqIndex, 1);

  const user = {
    name:          request.name,
    color:         pickColor(room),
    joinedAt:      Date.now(),
    lockedLines:   new Set(),
    lastHeartbeat: Date.now(),
    isHost:        false,
  };

  room.users[targetSocketId] = user;
  room.lastActivity = Date.now();

  return { user, room };
}

/**
 * Host denies a pending request.
 * Removes from pendingRequests without adding to users.
 */
export function denyRequest(roomId, { hostSocketId, targetSocketId }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== hostSocketId) return { error: "Only the host can deny." };

  const reqIndex = room.pendingRequests.findIndex((r) => r.socketId === targetSocketId);
  if (reqIndex === -1) return { error: "Request not found." };

  room.pendingRequests.splice(reqIndex, 1);
  return { success: true };
}

/**
 * Host kicks a member out of the room.
 * Returns { error } or { kickedUser }.
 */
export function kickMember(roomId, { hostSocketId, targetSocketId }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== hostSocketId) return { error: "Only the host can kick." };
  if (targetSocketId === hostSocketId)           return { error: "Host cannot kick themselves." };

  const kickedUser = room.users[targetSocketId];
  if (!kickedUser) return { error: "User not in room." };

  // Release any lines they were holding
  releaseAllLines(room, targetSocketId);
  delete room.users[targetSocketId];
  room.lastActivity = Date.now();

  return { kickedUser };
}

// ─── Code & Language ──────────────────────────────────────────────────────────

/**
 * Updates the code in a room. Any member can do this.
 * Returns { error } or { success }.
 */
export function updateCode(roomId, { socketId, code, editedLine }) {
  const room = rooms.get(roomId);
  if (!room)               return { error: "Room not found." };
  if (!room.users[socketId]) return { error: "Not in room." };

  room.code = code;
  room.lastActivity = Date.now();

  // Update heartbeat for the editor
  if (room.users[socketId]) {
    room.users[socketId].lastHeartbeat = Date.now();
  }

  return { success: true, editedLine };
}

/**
 * Changes the language. Host only.
 */
export function changeLanguage(roomId, { socketId, language }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.currentHostSocketId !== socketId) return { error: "Only the host can change language." };

  room.language = language;
  room.code = "";           // reset code when language changes
  room.lastActivity = Date.now();

  // Release all line locks since code is reset
  for (const socketId of Object.keys(room.users)) {
    releaseAllLines(room, socketId);
  }

  return { success: true };
}

// ─── Line Locking ─────────────────────────────────────────────────────────────

/**
 * Attempts to lock a line for a user.
 * Returns { error } if line is taken, or { success, lockedBy } if granted.
 */
export function lockLine(roomId, { socketId, lineNumber }) {
  const room = rooms.get(roomId);
  if (!room)                 return { error: "Room not found." };
  if (!room.users[socketId]) return { error: "Not in room." };

  // Check if any OTHER user holds this line
  for (const [sid, user] of Object.entries(room.users)) {
    if (sid !== socketId && user.lockedLines.has(lineNumber)) {
      return {
        error:     "Line is locked.",
        lockedBy:  user.name,
        color:     user.color,
        lineNumber,
      };
    }
  }

  // Grant the lock
  room.users[socketId].lockedLines.add(lineNumber);
  room.users[socketId].lastHeartbeat = Date.now();

  return {
    success:    true,
    lineNumber,
    socketId,
    userName:   room.users[socketId].name,
    color:      room.users[socketId].color,
  };
}

/**
 * Releases a specific line for a user.
 */
export function releaseLine(roomId, { socketId, lineNumber }) {
  const room = rooms.get(roomId);
  if (!room)                 return { error: "Room not found." };
  if (!room.users[socketId]) return { error: "Not in room." };

  room.users[socketId].lockedLines.delete(lineNumber);
  return { success: true, lineNumber, socketId };
}

/**
 * Releases ALL lines held by a user. Used on disconnect/kick.
 */
function releaseAllLines(room, socketId) {
  const user = room.users[socketId];
  if (!user) return;
  user.lockedLines.clear();
}

// ─── Disconnect Handling ──────────────────────────────────────────────────────

/**
 * Called when a socket disconnects.
 * Handles host transfer if needed.
 * Returns { room, wasHost, newHostSocketId, userLeft } or { error }.
 */
export function handleDisconnect(socketId) {
  // Find which room this socket belongs to
  let targetRoom = null;
  let targetRoomId = null;

  for (const [roomId, room] of rooms.entries()) {
    if (room.users[socketId]) {
      targetRoom   = room;
      targetRoomId = roomId;
      break;
    }
    // Also remove from pending requests if they disconnect while waiting
    const pendingIdx = room.pendingRequests.findIndex((r) => r.socketId === socketId);
    if (pendingIdx !== -1) {
      room.pendingRequests.splice(pendingIdx, 1);
    }
  }

  if (!targetRoom) return { error: "Socket not in any room." };

  const userLeft = targetRoom.users[socketId];
  const wasHost  = targetRoom.currentHostSocketId === socketId;

  // Release all line locks
  releaseAllLines(targetRoom, socketId);
  delete targetRoom.users[socketId];
  targetRoom.lastActivity = Date.now();

  let newHostSocketId = null;

  if (wasHost) {
    // Try to transfer host to oldest remaining member
    newHostSocketId = getOldestMember(targetRoom);
    if (newHostSocketId) {
      targetRoom.currentHostSocketId = newHostSocketId;
      targetRoom.users[newHostSocketId].isHost = true;
    } else {
      // Room is empty — will be cleaned up by the idle cleanup interval
      targetRoom.currentHostSocketId = null;
    }
  }

  return {
    room:             targetRoom,
    roomId:           targetRoomId,
    wasHost,
    newHostSocketId,
    userLeft,
    isEmpty:          Object.keys(targetRoom.users).length === 0,
  };
}

/**
 * Called when the primary host rejoins a room.
 * Restores their host status and returns the room state.
 */
export function primaryHostRejoin(roomId, { socketId, name }) {
  const room = rooms.get(roomId);
  if (!room) return { error: "Room not found." };
  if (room.primaryHostName !== name) return { error: "You are not the primary host of this room." };

  // Demote current temp host back to member
  if (room.currentHostSocketId && room.users[room.currentHostSocketId]) {
    room.users[room.currentHostSocketId].isHost = false;
  }

  // Add primary host back as a user
  room.users[socketId] = {
    name,
    color:         USER_COLORS[0], // primary host always gets first color
    joinedAt:      Date.now(),
    lockedLines:   new Set(),
    lastHeartbeat: Date.now(),
    isHost:        true,
  };

  room.currentHostSocketId = socketId;
  room.lastActivity = Date.now();

  return { room };
}

// ─── Heartbeat & Auto-release ─────────────────────────────────────────────────

/**
 * Updates heartbeat timestamp for a socket.
 * Called periodically from the client to signal "still alive".
 */
export function updateHeartbeat(roomId, socketId) {
  const room = rooms.get(roomId);
  if (!room || !room.users[socketId]) return;
  room.users[socketId].lastHeartbeat = Date.now();
}

/**
 * Checks all rooms for stale line locks (user went silent but didn't disconnect cleanly).
 * Returns a list of releases that need to be broadcast.
 * Called every LINE_LOCK_HEARTBEAT_MS from index.js.
 */
export function checkStaleLocks() {
  const releases = []; // { roomId, socketId, lines: [...] }
  const now = Date.now();

  for (const [roomId, room] of rooms.entries()) {
    for (const [socketId, user] of Object.entries(room.users)) {
      if (user.lockedLines.size === 0) continue;

      const isStale = now - user.lastHeartbeat > LINE_LOCK_HEARTBEAT_MS * 2;
      if (isStale) {
        const lines = [...user.lockedLines];
        user.lockedLines.clear();
        releases.push({ roomId, socketId, lines });
      }
    }
  }

  return releases;
}

// ─── Room Cleanup ─────────────────────────────────────────────────────────────

/**
 * Deletes rooms that have been empty/idle for ROOM_IDLE_TIMEOUT_MS.
 * Called on an interval from index.js.
 */
export function cleanupIdleRooms() {
  const now = Date.now();
  for (const [roomId, room] of rooms.entries()) {
    const isEmpty  = Object.keys(room.users).length === 0;
    const isIdle   = now - room.lastActivity > ROOM_IDLE_TIMEOUT_MS;
    if (isEmpty && isIdle) {
      rooms.delete(roomId);
      console.log(`[roomManager] Cleaned up idle room ${roomId}`);
    }
  }
}

// ─── Read helpers (used by index.js to broadcast state) ───────────────────────

export function getRoom(roomId) {
  return rooms.get(roomId) ?? null;
}

/**
 * Returns a serializable snapshot of a room's user list.
 * Sets are not JSON-serialisable, so we convert lockedLines to arrays.
 */
export function serializeUsers(room) {
  const result = {};
  for (const [socketId, user] of Object.entries(room.users)) {
    result[socketId] = {
      name:        user.name,
      color:       user.color,
      isHost:      user.isHost,
      lockedLines: [...user.lockedLines],
    };
  }
  return result;
}

/**
 * Returns everything a newly approved member needs to sync up.
 */
export function getRoomStateForNewMember(roomId) {
  const room = rooms.get(roomId);
  if (!room) return null;
  return {
    roomId,
    code:     room.code,
    language: room.language,
    users:    serializeUsers(room),
  };
}