// MongoDB connection (Mongoose). Connects lazily on first use using MONGODB_URI.
// Models (reviews, accounts, room designs) register against this single
// connection.
//
// Serverless note: on Vercel the module may be evaluated once per cold start but
// the container is reused across many invocations. We cache the connection
// *promise* on globalThis so concurrent requests share one in-flight handshake
// instead of opening a new pool per request (which exhausts Atlas connections).

const mongoose = require("mongoose");

// Survives module re-evaluation within a warm serverless container.
const cache = (globalThis.__treeviewMongo ??= { conn: null, promise: null });

// Attached once per process, not once per connect() call, so repeated calls
// don't stack duplicate listeners.
if (!cache.listenersAttached) {
  mongoose.connection.on("connected", () => console.log("MongoDB connected"));
  mongoose.connection.on("error", (err) => console.error("[mongo error]", err.message));
  mongoose.connection.on("disconnected", () => console.warn("MongoDB disconnected"));
  cache.listenersAttached = true;
}

// Connect to MongoDB Atlas. Resolves when the connection is open; rejects if the
// URI is missing or the handshake fails. Safe to call on every request — after
// the first success it resolves immediately from cache.
async function connectDB() {
  if (cache.conn) return cache.conn;

  if (!cache.promise) {
    const uri = process.env.MONGODB_URI;
    if (!uri) {
      // Thrown per-request rather than at import time, so a missing variable
      // surfaces as a readable 503 instead of killing the whole function.
      throw new Error("MONGODB_URI is not set");
    }

    cache.promise = mongoose
      .connect(uri, {
        serverSelectionTimeoutMS: 10000, // fail fast if the cluster is unreachable
      })
      .then((m) => m.connection);
  }

  try {
    cache.conn = await cache.promise;
  } catch (err) {
    cache.promise = null; // let the next request retry instead of caching the failure
    throw err;
  }

  return cache.conn;
}

// 1 = connected, 0 = disconnected, 2 = connecting, 3 = disconnecting
function isConnected() {
  return mongoose.connection.readyState === 1;
}

module.exports = { connectDB, isConnected, mongoose };
