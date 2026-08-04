import "dotenv/config";
import { ZipArchive } from "archiver";
import multer from "multer";
import unzipper from "unzipper";
import { Readable } from "stream";
import path from "path";
import cors from "cors";
import express from "express";
import { randomUUID } from "crypto";
import { createServer } from "http";
import { Server } from "socket.io";
import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";
import jwt from "jsonwebtoken";
import {
  connectDB,
  dbFindUserByGoogleId,
  dbCreateUser,
  dbFindUserById,
  dbCreateProject,
  dbFindProjectByRoomId,
  dbAddProjectMember,
  dbGetUserProjects,
} from "./db.js";
import { executeCode, fileNames } from "./services/codeRunner.js";
import {
  createRoom,
  validateRoomEntry,
  addPendingRequest,
  approveRequest,
  denyRequest,
  kickMember,
  updateFile,
  createFile,
  deleteFile,
  renameFile,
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
  getSnapshotFiles,
  restoreRoomsFromDB,
  langFromFilename,
  restoreSnapshot,
  loadFilesIntoRoom,
} from "./roomManager.js";

const PORT = process.env.PORT || 4000;

const app        = express();
const httpServer = createServer(app);

app.use(cors({ origin: "http://localhost:5173" }));
app.use(express.json({ limit: "1mb" }));

const io = new Server(httpServer, {
  cors: { origin: "http://localhost:5173", methods: ["GET", "POST"] },
});

// ─── Auth: Passport + JWT ─────────────────────────────────────────────────────
// This app is JWT-only — no express-session, no serializeUser/deserializeUser.
// The JWT (signed below, verified in authenticateJWT / the socket middleware)
// is the sole source of auth state, hence { session: false } everywhere.

const JWT_SECRET = process.env.JWT_SECRET;

passport.use(new GoogleStrategy(
  {
    clientID:     process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL:  "http://localhost:4000/auth/google/callback",
  },
  (_accessToken, _refreshToken, profile, done) => {
    try {
      let user = dbFindUserByGoogleId(profile.id);
      if (!user) {
        user = dbCreateUser({
          googleId: profile.id,
          name:     profile.displayName ?? "Unknown",
          email:    profile.emails?.[0]?.value ?? null,
          avatar:   profile.photos?.[0]?.value ?? null,
        });
      }
      done(null, user);
    } catch (err) {
      done(err);
    }
  }
));

app.use(passport.initialize());

function signUserToken(user) {
  return jwt.sign(
    { id: user.id, googleId: user.googleId, name: user.name, email: user.email, avatar: user.avatar },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
}

function authenticateJWT(req, res, next) {
  const header = req.headers.authorization;
  const token  = header?.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) { res.status(401).json({ error: "No token provided." }); return; }
  try {
    req.authUser = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token." });
  }
}

app.get("/auth/google", passport.authenticate("google", { scope: ["profile", "email"], session: false }));

app.get(
  "/auth/google/callback",
  passport.authenticate("google", { session: false, failureRedirect: "http://localhost:5173/?authError=1" }),
  (req, res) => {
    const token = signUserToken(req.user);
    res.redirect(`http://localhost:5173/?token=${token}`);
  }
);

app.get("/auth/me", authenticateJWT, (req, res) => {
  const user = dbFindUserById(req.authUser.id);
  if (!user) { res.status(404).json({ error: "User not found." }); return; }
  res.json({ user });
});

app.post("/auth/logout", (_req, res) => {
  res.json({ success: true });
});

// GET /api/projects — the dashboard's project grid. Not part of the original
// route list, but dbGetUserProjects() needs something to expose it over HTTP.
app.get("/api/projects", authenticateJWT, (req, res) => {
  res.json({ projects: dbGetUserProjects(req.authUser.id) });
});

// ─── REST Routes ──────────────────────────────────────────────────────────────

app.get("/health", (_req, res) => res.json({ status: "ok" }));

app.post("/api/run", async (req, res) => {
  const { language, code, allFiles, entryFile } = req.body;
  if (!fileNames[language] || typeof code !== "string") {
    res.status(400).json({ error: "Invalid language or code." });
    return;
  }
  try {
    res.json(await executeCode(language, code, allFiles ?? null, entryFile ?? null));
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "Code execution failed." });
  }
});



// ── AI Simulation ─────────────────────────────────────────────────────────────
// POST /api/ai-simulate
// Sends all project files to Claude and gets back a simulation of what happens
app.post("/api/ai-simulate", async (req, res) => {
  const { files } = req.body;
  if (!files || Object.keys(files).length === 0) {
    res.status(400).json({ error: "No files provided." });
    return;
  }

  const GROQ_API_KEY = process.env.GROQ_API_KEY;
  if (!GROQ_API_KEY) {
    res.status(500).json({ error: "AI simulation not configured. Add GROQ_API_KEY to server .env file." });
    return;
  }

  // Build file summary — cap at 8000 chars to stay within token limits
  const fileSummary = Object.entries(files)
    .map(([name, file]) => "// ===== " + name + " =====\n" + (file.content ?? ""))
    .join("\n\n")
    .substring(0, 8000);

  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type":  "application/json",
        "Authorization": "Bearer " + GROQ_API_KEY,
      },
      body: JSON.stringify({
        model:      "llama-3.3-70b-versatile",
        max_tokens: 1000,
        messages: [
          {
            role:    "system",
            content: "You are a code analysis assistant for CodeDrive, a collaborative coding tool. Analyze full-stack projects and explain what they do clearly and concisely. Use emojis to make output readable."
          },
          {
            role:    "user",
            content: "Analyze this full-stack project and simulate what would happen when it runs:\n\n" +
              "1. 🖥️ Backend: What does the server do? (endpoints, logic, database)\n" +
              "2. 🎨 Frontend: What does the UI show? (pages, components, user flow)\n" +
              "3. 🔗 Connection: How do frontend and backend communicate?\n" +
              "4. ✅ Expected output: What would a user see/experience?\n" +
              "5. ⚠️ Issues: Any bugs, missing configs, or problems?\n\n" +
              "Keep it under 400 words.\n\nProject files:\n" + fileSummary
          }
        ]
      }),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      res.status(500).json({ error: err.error?.message ?? "AI request failed." });
      return;
    }

    const data = await response.json();
    const text = data.choices?.[0]?.message?.content ?? "No response from AI.";
    res.json({ output: text });
  } catch (err) {
    res.status(500).json({ error: "Could not reach AI service: " + err.message });
  }
});


// ── Export project as ZIP ─────────────────────────────────────────────────────
app.get("/api/export/:roomId", (req, res) => {
  const room = getRoom(req.params.roomId);
  if (!room) { res.status(404).json({ error: "Room not found." }); return; }

  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="codedrive-${req.params.roomId}.zip"`);

  const archive = new ZipArchive({ zlib: { level: 9 } });
  archive.pipe(res);

  for (const [filename, file] of Object.entries(room.files)) {
    archive.append(file.content ?? "", { name: filename });
  }
  archive.finalize();
});


// ── ZIP Upload ────────────────────────────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 100 * 1024 * 1024 },
});

const IGNORED = new Set(["node_modules", ".git", "dist", "build", ".next", "__pycache__", ".DS_Store"]);
function shouldIgnore(p) { return p.split("/").some((part) => IGNORED.has(part)); }

app.post("/api/upload-zip", upload.single("zip"), async (req, res) => {
  const { roomId } = req.body;
  if (!roomId) { res.status(400).json({ error: "roomId required." }); return; }

  try {
    const files = {};
    const zipStream = Readable.from(req.file.buffer);
    await new Promise((resolve, reject) => {
      zipStream.pipe(unzipper.Parse())
        .on("entry", (entry) => {
          const rawPath  = entry.path;
          const type     = entry.type;
          const parts    = rawPath.split("/");
          const cleanPath = parts.length > 1 && !parts[0].includes(".")
            ? parts.slice(1).join("/") : rawPath;

          if (!cleanPath || type === "Directory" || shouldIgnore(cleanPath)) {
            entry.autodrain(); return;
          }
          const chunks = [];
          entry.on("data",  (c) => chunks.push(c));
          entry.on("end",   () => {
            files[cleanPath] = {
              content:  Buffer.concat(chunks).toString("utf-8"),
              language: langFromFilename(cleanPath),
            };
          });
          entry.on("error", reject);
        })
        .on("finish", resolve)
        .on("error",  reject);
    });
    res.json({ success: true, files, fileCount: Object.keys(files).length });
  } catch (err) {
    res.status(500).json({ error: "Failed to extract ZIP: " + err.message });
  }
});

// ─── Socket Events ────────────────────────────────────────────────────────────

// Verify the JWT sent in the handshake (client/src/socket.js) and attach the
// user to socket.data.user. A missing/invalid token is NOT rejected here —
// anonymous passcode-based joins (no Google account) must keep working.
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (token) {
    try {
      socket.data.user = jwt.verify(token, JWT_SECRET);
    } catch {
      // ignore invalid/expired token — socket proceeds unauthenticated
    }
  }
  next();
});

io.on("connection", (socket) => {
  console.log(`[socket] connected: ${socket.id}`);

  // ── Room: Create ────────────────────────────────────────────────────────────
  socket.on("room:create", ({ hostName, projectName }) => {
    if (!hostName?.trim()) {
      socket.emit("room:error", { message: "Name is required." });
      return;
    }
    const { roomId, passcode } = createRoom({ hostName: hostName.trim(), hostSocketId: socket.id });
    socket.data.roomId   = roomId;
    socket.data.userName = hostName.trim();
    socket.data.isHost   = true;
    socket.join(roomId);

    // Authenticated (Google-signed-in) sockets also get a project row so the
    // room shows up on their dashboard
    if (socket.data.user?.id) {
      dbCreateProject({
        name:    projectName?.trim() || `Room ${roomId}`,
        roomId,
        passcode,
        ownerId: socket.data.user.id,
      });
    }

    socket.emit("room:created", { roomId, passcode });
    // Also send the host their own user entry so users state is populated
    const createdRoom = getRoom(roomId);
    if (createdRoom) {
      socket.emit("room:users_updated", { users: serializeUsers(createdRoom) });
    }
    console.log(`[room] ${roomId} created by ${hostName}`);
  });

  // ── Room: Request to Join ───────────────────────────────────────────────────
  socket.on("room:request_join", ({ roomId, passcode, userName }) => {
    if (!userName?.trim()) {
      socket.emit("room:error", { message: "Name is required." });
      return;
    }
    const validation = validateRoomEntry(roomId, passcode);
    if (validation.error) { socket.emit("room:error", { message: validation.error }); return; }

    const result = addPendingRequest(roomId, { socketId: socket.id, name: userName.trim() });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }

    socket.data.roomId   = roomId;
    socket.data.userName = userName.trim();
    socket.data.isHost   = false;

    socket.emit("room:pending", { message: "Waiting for host approval…" });

    const room = getRoom(roomId);
    if (room?.currentHostSocketId) {
      io.to(room.currentHostSocketId).emit("room:join_request", { socketId: socket.id, name: userName.trim() });
    }
    console.log(`[room] ${userName} requested to join ${roomId}`);
  });

  // ── Room: Approve Join ──────────────────────────────────────────────────────
  socket.on("room:approve", ({ roomId, targetSocketId }) => {
    const result = approveRequest(roomId, { hostSocketId: socket.id, targetSocketId });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }

    const { room } = result;
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (targetSocket) targetSocket.join(roomId);

    // room:approve only carries roomId, not projectId — look the project up,
    // then record the joining user as a member (only if they're signed in)
    const joiningUserId = targetSocket?.data?.user?.id;
    if (joiningUserId) {
      const project = dbFindProjectByRoomId(roomId);
      if (project) dbAddProjectMember({ projectId: project.id, userId: joiningUserId, role: "member" });
    }

    io.to(targetSocketId).emit("room:joined", getRoomStateForNewMember(roomId));
    io.to(roomId).emit("room:users_updated", { users: serializeUsers(room) });
    console.log(`[room] ${targetSocketId} approved into ${roomId}`);
  });

  // ── Room: Deny Join ─────────────────────────────────────────────────────────
  socket.on("room:deny", ({ roomId, targetSocketId }) => {
    const result = denyRequest(roomId, { hostSocketId: socket.id, targetSocketId });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }
    io.to(targetSocketId).emit("room:denied", { message: "Your request to join was denied by the host." });
  });

  // ── Room: Kick Member ───────────────────────────────────────────────────────
  socket.on("room:kick", ({ roomId, targetSocketId }) => {
    const result = kickMember(roomId, { hostSocketId: socket.id, targetSocketId });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }

    const room = getRoom(roomId);
    io.to(targetSocketId).emit("room:kicked", { message: "You have been removed from the room by the host." });
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (targetSocket) targetSocket.leave(roomId);
    if (room) io.to(roomId).emit("room:users_updated", { users: serializeUsers(room) });
  });

  // ── Room: Primary Host Rejoin ───────────────────────────────────────────────
  socket.on("room:host_rejoin", ({ roomId, passcode, userName }) => {
    const validation = validateRoomEntry(roomId, passcode);
    if (validation.error) { socket.emit("room:error", { message: validation.error }); return; }

    const result = primaryHostRejoin(roomId, { socketId: socket.id, name: userName });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }

    const { room } = result;
    socket.data.roomId = roomId; socket.data.userName = userName; socket.data.isHost = true;
    socket.join(roomId);
    socket.emit("room:joined", { ...getRoomStateForNewMember(roomId), isHost: true });
    io.to(roomId).emit("room:users_updated", { users: serializeUsers(room) });
    io.to(roomId).emit("room:host_changed", { newHostSocketId: socket.id, newHostName: userName });
  });

  // ── File: Update (replaces code:update) ─────────────────────────────────────
  // Payload: { roomId, filename, content }
  socket.on("file:update", ({ roomId, filename, content }) => {
    const result = updateFile(roomId, { socketId: socket.id, filename, content });
    if (result.error) return;
    // Broadcast to everyone EXCEPT sender — they already have the update locally
    socket.to(roomId).emit("file:updated", { filename, content, updatedBy: socket.data.userName });
  });

  // ── File: Create ─────────────────────────────────────────────────────────────
  // Payload: { roomId, filename }
  socket.on("file:create", ({ roomId, filename }) => {
    const result = createFile(roomId, { socketId: socket.id, filename });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }
    // Tell everyone in the room a new file was added
    io.to(roomId).emit("file:created", {
      filename:  result.filename,
      language:  result.language,
      createdBy: socket.data.userName,
    });
  });

  // ── File: Delete ─────────────────────────────────────────────────────────────
  // Payload: { roomId, filename }
  socket.on("file:delete", ({ roomId, filename }) => {
    const result = deleteFile(roomId, { socketId: socket.id, filename });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }
    io.to(roomId).emit("file:deleted", { filename, deletedBy: socket.data.userName });
  });

  // ── File: Rename ─────────────────────────────────────────────────────────────
  // Payload: { roomId, oldName, newName }
  socket.on("file:rename", ({ roomId, oldName, newName }) => {
    const result = renameFile(roomId, { socketId: socket.id, oldName, newName });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }
    io.to(roomId).emit("file:renamed", {
      oldName:   result.oldName,
      newName:   result.newName,
      renamedBy: socket.data.userName,
    });
  });


  // ── File: Delete Request (anyone requests, host approves) ────────────────────
  // Payload: { roomId, filename, requestedBy }
  socket.on("file:delete_request", ({ roomId, filename, requestedBy }) => {
    const room = getRoom(roomId);
    if (!room || !room.users[socket.id]) return;
    // Send request to host for approval
    if (room.currentHostSocketId) {
      io.to(room.currentHostSocketId).emit("file:delete_requested", {
        filename,
        requestedBy,
        socketId: socket.id,
      });
    }
  });

  // ── File: Delete Approve (host confirms deletion) ─────────────────────────────
  // Payload: { roomId, filename }
  socket.on("file:delete_approve", ({ roomId, filename }) => {
    const result = deleteFile(roomId, { socketId: socket.id, filename });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }
    io.to(roomId).emit("file:deleted", { filename, deletedBy: socket.data.userName });
  });

  // ── File: Delete Deny (host denies deletion) ──────────────────────────────────
  // Payload: { roomId, filename, requesterSocketId }
  socket.on("file:delete_deny", ({ roomId, filename, requesterSocketId }) => {
    io.to(requesterSocketId).emit("file:delete_denied", {
      filename,
      message: `Host denied deletion of ${filename}.`,
    });
  });

  // ── Line: Lock ───────────────────────────────────────────────────────────────
  // Payload: { roomId, filename, lineNumber }
  socket.on("line:lock", ({ roomId, filename, lineNumber }) => {
    const result = lockLine(roomId, { socketId: socket.id, filename, lineNumber });
    if (result.error) {
      socket.emit("line:blocked", {
        lineNumber: result.lineNumber,
        filename:   result.filename,
        lockedBy:   result.lockedBy,
        color:      result.color,
        message:    `Line ${lineNumber} is being edited by ${result.lockedBy}`,
      });
      return;
    }
    socket.to(roomId).emit("line:locked", {
      lineNumber: result.lineNumber,
      filename:   result.filename,
      socketId:   result.socketId,
      userName:   result.userName,
      color:      result.color,
    });
  });

  // ── Line: Release ────────────────────────────────────────────────────────────
  // Payload: { roomId, filename, lineNumber }
  socket.on("line:release", ({ roomId, filename, lineNumber }) => {
    const result = releaseLine(roomId, { socketId: socket.id, filename, lineNumber });
    if (result.error) return;
    socket.to(roomId).emit("line:released", {
      lineNumber: result.lineNumber,
      filename:   result.filename,
      socketId:   result.socketId,
    });
  });

  // ── Chat ─────────────────────────────────────────────────────────────────────
  socket.on("chat:message", ({ roomId, message }) => {
    const room = getRoom(roomId);
    if (!room || !room.users[socket.id]) return;
    io.to(roomId).emit("chat:message", {
      id:        randomUUID(),
      socketId:  socket.id,
      userName:  socket.data.userName,
      message,
      createdAt: new Date().toISOString(),
    });
  });

  // ── History: Save ────────────────────────────────────────────────────────────
  socket.on("history:save", ({ roomId }) => {
    const result = saveSnapshot(roomId, { socketId: socket.id });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }
    const listResult = getSnapshotList(roomId);
    io.to(roomId).emit("history:updated", { snapshots: listResult.snapshots });
    console.log(`[history] v${result.meta.version} saved in ${roomId} by ${result.meta.savedBy}`);
  });

  // ── History: View snapshot files ─────────────────────────────────────────────
  socket.on("history:view", ({ roomId, version }) => {
    const result = getSnapshotFiles(roomId, { version });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }
    socket.emit("history:snapshot_files", result);
  });


  // ── ZIP: Load extracted files into room ──────────────────────────────────────
  // Payload: { roomId, files } — files is { filename: { content, language } }
  socket.on("zip:load", ({ roomId, files }) => {
    const room = getRoom(roomId);
    if (!room || !room.users[socket.id]) return;
    const result = loadFilesIntoRoom(roomId, files);
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }
    // Tell everyone the file tree has been replaced
    io.to(roomId).emit("zip:loaded", {
      files:     result.files,
      loadedBy:  socket.data.userName,
      fileCount: Object.keys(files).length,
    });
  });




  // ── History: Restore Snapshot ─────────────────────────────────────────────────
  // Payload: { roomId, version }
  socket.on("history:restore", ({ roomId, version }) => {
    const result = restoreSnapshot(roomId, { version });
    if (result.error) { socket.emit("room:error", { message: result.error }); return; }
    // Reuse zip:loaded event — same effect: replace all files for everyone
    io.to(roomId).emit("zip:loaded", {
      files:     result.files,
      loadedBy:  socket.data.userName,
      fileCount: Object.keys(result.files).length,
      restoredVersion: version,
    });
    showToast && null; // no-op
    console.log(`[history] v${version} restored in ${roomId} by ${socket.data.userName}`);
  });


  // ── Chat: Typing indicators ───────────────────────────────────────────────────
  socket.on("chat:typing", ({ roomId }) => {
    socket.to(roomId).emit("chat:typing", { socketId: socket.id, userName: socket.data.userName });
  });
  socket.on("chat:stopped_typing", ({ roomId }) => {
    socket.to(roomId).emit("chat:stopped_typing", { socketId: socket.id });
  });

  // ── Room: Run triggered (notify others who clicked run) ──────────────────────
  socket.on("room:run_triggered", ({ roomId, triggeredBy }) => {
    socket.to(roomId).emit("room:run_triggered", { triggeredBy });
  });

  // ── Yjs: Relay update to other clients in the room ───────────────────────────
  // Payload: { roomId, filename, update } — update is a Uint8Array encoded as base64
  socket.on("yjs:update", ({ roomId, filename, update }) => {
    // Just relay to everyone else — server doesn't need to understand Yjs updates
    socket.to(roomId).emit("yjs:update", { filename, update });
  });

  // ── Yjs: New client requests current doc state ────────────────────────────────
  // Payload: { roomId, filename }
  // We broadcast to room asking someone to send their full doc state
  socket.on("yjs:request_state", ({ roomId, filename }) => {
    socket.to(roomId).emit("yjs:send_state", { filename, requesterId: socket.id });
  });

  // ── Yjs: Client sends their full doc state to a new joiner ───────────────────
  // Payload: { roomId, filename, state, requesterId }
  socket.on("yjs:state", ({ roomId, filename, state, requesterId }) => {
    io.to(requesterId).emit("yjs:state", { filename, state });
  });

  // ── User: Active File (presence) ─────────────────────────────────────────────
  // Payload: { roomId, filename }
  // Broadcasts which file this user is currently viewing to others in the room
  socket.on("user:active_file", ({ roomId, filename }) => {
    socket.to(roomId).emit("user:active_file", {
      socketId: socket.id,
      filename,
    });
  });

  // ── Heartbeat ────────────────────────────────────────────────────────────────
  socket.on("heartbeat", ({ roomId }) => updateHeartbeat(roomId, socket.id));

  // ── Disconnect ───────────────────────────────────────────────────────────────
  socket.on("disconnect", () => {
    const result = handleDisconnect(socket.id);
    if (result.error) return;

    const { roomId, room, wasHost, newHostSocketId, userLeft, isEmpty } = result;
    if (isEmpty) { console.log(`[room] ${roomId} is now empty`); return; }

    io.to(roomId).emit("room:users_updated", { users: serializeUsers(room) });

    if (wasHost && newHostSocketId) {
      io.to(roomId).emit("room:host_changed", {
        newHostSocketId,
        newHostName: room.users[newHostSocketId]?.name,
        message: `${userLeft?.name} (host) disconnected. ${room.users[newHostSocketId]?.name} is now the host.`,
      });
    }
    console.log(`[socket] disconnected: ${socket.id} (${userLeft?.name})`);
  });
});

// ─── Background: stale lock cleanup ──────────────────────────────────────────
setInterval(() => {
  const releases = checkStaleLocks();
  for (const { roomId, socketId, lines } of releases) {
    for (const { filename, lineNumber } of lines) {
      io.to(roomId).emit("line:released", { filename, lineNumber, socketId });
    }
  }
}, 5000);

// ─── Start ────────────────────────────────────────────────────────────────────
connectDB().then(async () => {
  await restoreRoomsFromDB();
  httpServer.listen(PORT, () => {
    console.log(`CodeDrive server running on http://localhost:${PORT}`);
  });
});