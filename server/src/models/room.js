// ─── models/Room.js ─────────────────────────────────────────────────────────
// Persisted version of a room. We do NOT store live socket/connection state
// here (connected users, line locks, heartbeats) — that stays in-memory in
// roomManager.js because it's ephemeral and changes too fast to be worth
// writing to a database. This schema only stores what actually needs to
// survive a server restart: room metadata, the latest code, and version
// history snapshots.

import mongoose from "mongoose";

const snapshotSchema = new mongoose.Schema(
  {
    version:      { type: Number, required: true },
    code:         { type: String, required: true },
    language:     { type: String, required: true },
    savedBy:      { type: String, required: true },
    savedByColor: { type: String, required: true },
    timestamp:    { type: Date, default: Date.now },
  },
  { _id: false } // we don't need a separate Mongo _id for each snapshot
);

const roomSchema = new mongoose.Schema(
  {
    roomId: {
      type: String,
      required: true,
      unique: true, // prevents two rooms from ever sharing an ID in the DB
    },
    primaryHostName: {
      type: String,
      required: true,
    },
    language: {
      type: String,
      default: "javascript",
    },
    code: {
      type: String,
      default: "",
    },
    snapshots: {
      type: [snapshotSchema],
      default: [],
    },
  },
  {
    timestamps: true, // adds createdAt and updatedAt automatically
  }
);

export const Room = mongoose.model("Room", roomSchema);