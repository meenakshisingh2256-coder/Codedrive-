import "dotenv/config";
import cors from "cors";
import express from "express";
import { randomUUID } from "crypto";
import { createServer } from "http";
import { Server } from "socket.io";
import { connectDB } from "./db.js";
import { executeCode, fileNames } from "./services/codeRunner.js";
import {
  createRoom,
  validateRoomEntry,
  addPendingRequest,
  approveRequest,
  denyRequest,
  kickMember,
  updateCode,
  changeLanguage,
  lockLine,
  releaseLine,
  handleDisconnect,
  primaryHostRejoin,
  updateHeartbeat,
  checkStaleLocks,
  getRoom,
  serializeUsers,
  getRoomStateForNewMember,
  saveSnapshot,
  getSnapshotList,
  getSnapshotCode,
} from "./roomManager.js";

const PORT = process.env.PORT || 4000;

const app = express();
const httpServer = createServer(app);

app.use(cors({ origin: "http://localhost:5173" }));
app.use(express.json({ limit: "1mb" }));

const io = new Server(httpServer, {
  cors: {
    origin: "http://localhost:5173",
    methods: ["GET", "POST"],
  },
});

// ─── REST Routes ──────────────────────────────────────────────────────────────

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.post("/api/run", async (req, res) => {
  const { language, code } = req.body;

  if (!fileNames[language] || typeof code !== "string") {
    res.status(400).json({ error: "Invalid language or code." });
    return;
  }

  try {
    const result = await executeCode(language, code);
    res.json(result);
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : "Code execution failed.",
    });
  }
});

// ─── Socket Events ────────────────────────────────────────────────────────────

io.on("connection", (socket) => {
  console.log(`[socket] connected: ${socket.id}`);

  // ── Room: Create ────────────────────────────────────────────────────────────
  // Emitted by: host when they click "Create Room"
  // Payload:    { hostName }
  // Response:   room:created → { roomId, passcode }
  socket.on("room:create", ({ hostName }) => {
    if (!hostName?.trim()) {
      socket.emit("room:error", { message: "Name is required." });
      return;
    }

    const { roomId, passcode } = createRoom({
      hostName: hostName.trim(),
      hostSocketId: socket.id,
    });

    // Store on socket so we can look it up on disconnect
    socket.data.roomId   = roomId;
    socket.data.userName = hostName.trim();
    socket.data.isHost   = true;

    socket.join(roomId);

    socket.emit("room:created", { roomId, passcode });
    console.log(`[room] ${roomId} created by ${hostName}`);
  });

  // ── Room: Request to Join ───────────────────────────────────────────────────
  // Emitted by: member after entering room ID + passcode + name
  // Payload:    { roomId, passcode, userName }
  // Response:   room:pending (to requester) or room:error
  //             room:join_request (to host) with requester info
  socket.on("room:request_join", ({ roomId, passcode, userName }) => {
    if (!userName?.trim()) {
      socket.emit("room:error", { message: "Name is required." });
      return;
    }

    const validation = validateRoomEntry(roomId, passcode);
    if (validation.error) {
      socket.emit("room:error", { message: validation.error });
      return;
    }

    const result = addPendingRequest(roomId, {
      socketId: socket.id,
      name: userName.trim(),
    });

    if (result.error) {
      socket.emit("room:error", { message: result.error });
      return;
    }

    // Store name on socket for later
    socket.data.roomId   = roomId;
    socket.data.userName = userName.trim();
    socket.data.isHost   = false;

    // Tell the requester they're in the waiting room
    socket.emit("room:pending", {
      message: "Waiting for host approval…",
    });

    // Notify the host about the new request
    const room = getRoom(roomId);
    if (room?.currentHostSocketId) {
      io.to(room.currentHostSocketId).emit("room:join_request", {
        socketId: socket.id,
        name:     userName.trim(),
      });
    }

    console.log(`[room] ${userName} requested to join ${roomId}`);
  });

  // ── Room: Approve Join ──────────────────────────────────────────────────────
  // Emitted by: host
  // Payload:    { roomId, targetSocketId }
  socket.on("room:approve", ({ roomId, targetSocketId }) => {
    const result = approveRequest(roomId, {
      hostSocketId:    socket.id,
      targetSocketId,
    });

    if (result.error) {
      socket.emit("room:error", { message: result.error });
      return;
    }

    const { room } = result;

    // Add the approved socket to the Socket.IO room
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (targetSocket) {
      targetSocket.join(roomId);
    }

    // Send the new member the full current room state
    const state = getRoomStateForNewMember(roomId);
    io.to(targetSocketId).emit("room:joined", state);

    // Broadcast updated user list to everyone in the room
    io.to(roomId).emit("room:users_updated", {
      users: serializeUsers(room),
    });

    console.log(`[room] ${targetSocketId} approved into ${roomId}`);
  });

  // ── Room: Deny Join ─────────────────────────────────────────────────────────
  // Emitted by: host
  // Payload:    { roomId, targetSocketId }
  socket.on("room:deny", ({ roomId, targetSocketId }) => {
    const result = denyRequest(roomId, {
      hostSocketId:    socket.id,
      targetSocketId,
    });

    if (result.error) {
      socket.emit("room:error", { message: result.error });
      return;
    }

    // Tell the denied socket
    io.to(targetSocketId).emit("room:denied", {
      message: "Your request to join was denied by the host.",
    });

    console.log(`[room] ${targetSocketId} denied from ${roomId}`);
  });

  // ── Room: Kick Member ───────────────────────────────────────────────────────
  // Emitted by: host
  // Payload:    { roomId, targetSocketId }
  socket.on("room:kick", ({ roomId, targetSocketId }) => {
    const result = kickMember(roomId, {
      hostSocketId:    socket.id,
      targetSocketId,
    });

    if (result.error) {
      socket.emit("room:error", { message: result.error });
      return;
    }

    const room = getRoom(roomId);

    // Tell the kicked socket
    io.to(targetSocketId).emit("room:kicked", {
      message: "You have been removed from the room by the host.",
    });

    // Remove from Socket.IO room
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (targetSocket) {
      targetSocket.leave(roomId);
    }

    // Broadcast updated user list
    if (room) {
      io.to(roomId).emit("room:users_updated", {
        users: serializeUsers(room),
      });
    }

    console.log(`[room] ${targetSocketId} kicked from ${roomId}`);
  });

  // ── Room: Primary Host Rejoin ───────────────────────────────────────────────
  // Emitted by: primary host when they come back to their room
  // Payload:    { roomId, passcode, userName }
  socket.on("room:host_rejoin", ({ roomId, passcode, userName }) => {
    const validation = validateRoomEntry(roomId, passcode);
    if (validation.error) {
      socket.emit("room:error", { message: validation.error });
      return;
    }

    const result = primaryHostRejoin(roomId, {
      socketId: socket.id,
      name:     userName,
    });

    if (result.error) {
      socket.emit("room:error", { message: result.error });
      return;
    }

    const { room } = result;

    socket.data.roomId   = roomId;
    socket.data.userName = userName;
    socket.data.isHost   = true;

    socket.join(roomId);

    // Send host the full room state
    const state = getRoomStateForNewMember(roomId);
    socket.emit("room:joined", { ...state, isHost: true });

    // Notify everyone that host is back and user list changed
    io.to(roomId).emit("room:users_updated", {
      users: serializeUsers(room),
    });

    // Tell the old temp host they lost host status
    io.to(roomId).emit("room:host_changed", {
      newHostSocketId: socket.id,
      newHostName:     userName,
    });

    console.log(`[room] Primary host ${userName} rejoined ${roomId}`);
  });

  // ── Code: Update ────────────────────────────────────────────────────────────
  // Emitted by: any member when they type
  // Payload:    { roomId, code, editedLine }
  socket.on("code:update", ({ roomId, code, editedLine }) => {
    const result = updateCode(roomId, {
      socketId: socket.id,
      code,
      editedLine,
    });

    if (result.error) return;

    // Broadcast to everyone EXCEPT the sender
    socket.to(roomId).emit("code:update", {
      code,
      editedLine,
      userName:  socket.data.userName,
      editedAt:  new Date().toISOString(),
    });
  });

  // ── Language: Change ────────────────────────────────────────────────────────
  // Emitted by: host only
  // Payload:    { roomId, language }
  socket.on("language:change", ({ roomId, language }) => {
    const result = changeLanguage(roomId, {
      socketId: socket.id,
      language,
    });

    if (result.error) {
      socket.emit("room:error", { message: result.error });
      return;
    }

    // Broadcast to everyone including sender so all editors reset
    io.to(roomId).emit("language:changed", {
      language,
      changedBy: socket.data.userName,
    });
  });

  // ── Line: Lock ──────────────────────────────────────────────────────────────
  // Emitted by: any member when they click on a line
  // Payload:    { roomId, lineNumber }
  socket.on("line:lock", ({ roomId, lineNumber }) => {
    const result = lockLine(roomId, {
      socketId: socket.id,
      lineNumber,
    });

    if (result.error) {
      // Tell only this socket the line is blocked
      socket.emit("line:blocked", {
        lineNumber:  result.lineNumber,
        lockedBy:    result.lockedBy,
        color:       result.color,
        message:     `Line ${lineNumber} is being edited by ${result.lockedBy}`,
      });
      return;
    }

    // Broadcast the new lock to everyone else so they see the highlight
    socket.to(roomId).emit("line:locked", {
      lineNumber:  result.lineNumber,
      socketId:    result.socketId,
      userName:    result.userName,
      color:       result.color,
    });
  });

  // ── Line: Release ───────────────────────────────────────────────────────────
  // Emitted by: any member when they move off a line
  // Payload:    { roomId, lineNumber }
  socket.on("line:release", ({ roomId, lineNumber }) => {
    const result = releaseLine(roomId, {
      socketId: socket.id,
      lineNumber,
    });

    if (result.error) return;

    // Broadcast the release so everyone removes the highlight
    socket.to(roomId).emit("line:released", {
      lineNumber: result.lineNumber,
      socketId:   result.socketId,
    });
  });

  // ── Chat: Message ───────────────────────────────────────────────────────────
  // Payload: { roomId, message }
  socket.on("chat:message", ({ roomId, message }) => {
    const room = getRoom(roomId);
    if (!room || !room.users[socket.id]) return;

    io.to(roomId).emit("chat:message", {
      id:        randomUUID(),
      userName:  socket.data.userName,
      message,
      createdAt: new Date().toISOString(),
    });
  });


  // ── History: Save Snapshot ──────────────────────────────────────────────────
  // Payload: { roomId }
  socket.on("history:save", ({ roomId }) => {
    const result = saveSnapshot(roomId, { socketId: socket.id });
    if (result.error) {
      socket.emit("room:error", { message: result.error });
      return;
    }
    // Broadcast updated snapshot list (metadata only) to whole room
    const listResult = getSnapshotList(roomId);
    io.to(roomId).emit("history:updated", { snapshots: listResult.snapshots });
    console.log(`[history] v${result.meta.version} saved in ${roomId} by ${result.meta.savedBy}`);
  });

  // ── History: View Snapshot Code ─────────────────────────────────────────────
  // Payload: { roomId, version }
  socket.on("history:view", ({ roomId, version }) => {
    const result = getSnapshotCode(roomId, { version });
    if (result.error) {
      socket.emit("room:error", { message: result.error });
      return;
    }
    socket.emit("history:snapshot_code", result);
  });

  // ── Heartbeat ───────────────────────────────────────────────────────────────
  // Emitted by: client every 3 seconds to signal they're still alive
  // Payload:    { roomId }
  socket.on("heartbeat", ({ roomId }) => {
    updateHeartbeat(roomId, socket.id);
  });

  // ── Disconnect ──────────────────────────────────────────────────────────────
  socket.on("disconnect", () => {
    const result = handleDisconnect(socket.id);
    if (result.error) return;

    const { roomId, room, wasHost, newHostSocketId, userLeft, isEmpty } = result;

    if (isEmpty) {
      console.log(`[room] ${roomId} is now empty`);
      return;
    }

    // Broadcast updated user list to remaining members
    io.to(roomId).emit("room:users_updated", {
      users: serializeUsers(room),
    });

    // If host changed, notify the room
    if (wasHost && newHostSocketId) {
      io.to(roomId).emit("room:host_changed", {
        newHostSocketId,
        newHostName: room.users[newHostSocketId]?.name,
        message:     `${userLeft?.name} (host) disconnected. ${room.users[newHostSocketId]?.name} is now the host.`,
      });
    }

    console.log(`[socket] disconnected: ${socket.id} (${userLeft?.name})`);
  });
});

// ─── Background Intervals ─────────────────────────────────────────────────────

// Check for stale line locks every 5 seconds
setInterval(() => {
  const releases = checkStaleLocks();
  for (const { roomId, socketId, lines } of releases) {
    for (const lineNumber of lines) {
      io.to(roomId).emit("line:released", { lineNumber, socketId });
    }
    console.log(`[locks] Auto-released ${lines.length} stale lock(s) for ${socketId}`);
  }
}, 5000);



// ─── Start ────────────────────────────────────────────────────────────────────

// We connect to MongoDB BEFORE starting the server to listen, so that if the
// connection string is wrong or Atlas is unreachable, the app fails loudly
// and immediately on startup — rather than starting up "successfully" and
// only breaking later when someone tries to save a snapshot.
connectDB().then(() => {
  httpServer.listen(PORT, () => {
    console.log(`CodeDrive server running on http://localhost:${PORT}`);
  });
});