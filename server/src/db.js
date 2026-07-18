// ─── db.js ──────────────────────────────────────────────────────────────────
// Sets up the MongoDB connection using Mongoose.
// This is called once when the server starts (see index.js).

import mongoose from "mongoose";

export async function connectDB() {
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    throw new Error(
      "MONGODB_URI is not set. Did you create a .env file in /server?"
    );
  }

  try {
    await mongoose.connect(uri);
    console.log("[db] Connected to MongoDB Atlas");
  } catch (error) {
    console.error("[db] Failed to connect to MongoDB:", error.message);
    // We exit here because the app can't function correctly without a DB connection.
    // Failing fast and loud is better than silently running with broken persistence.
    process.exit(1);
  }
}