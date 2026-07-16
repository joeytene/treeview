// TreeView Backend — Photo Upload Server
// Receives 6 dorm photos from the browser, validates them, and stores them on disk.
// Each upload gets a UUID folder with renamed photos (01-north.jpg, etc.) and metadata.json.

const path = require("path"); // Path utilities: join paths safely (before dotenv so .env path is reliable)
require("dotenv").config({ path: path.join(__dirname, ".env") });
const express = require("express");
const multer = require("multer"); // Middleware to parse multipart form uploads (files)
const cors = require("cors"); // Allow cross-origin requests
const fs = require("fs"); // File system: read/write to disk
const { randomUUID } = require("crypto"); // Generate unique upload IDs
const { connectDB, isConnected } = require("./db"); // MongoDB (Mongoose) connection
const { router: apiRouter, isValidUploadId, getUploadRecord, saveUploadRecord } = require("./routes/api");
const Dorm = require("./models/Dorm");
const { buildDorms, buildTourConfigs, buildReviews, LANDMARKS, QUIZ_QUESTIONS } = require("./data/seedData");
const Landmark = require("./models/Landmark");
const Tour = require("./models/Tour");
const QuizQuestion = require("./models/QuizQuestion");
const Review = require("./models/Review");

const app = express();
const PORT = process.env.PORT || 3000;

// Where uploaded photos are stored: ./uploads/<uploadId>/<photo-files>
const UPLOADS_DIR = path.join(__dirname, "uploads");

// Upload constraints
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB per photo
const MAX_FILES = 6; // Exactly 6 photos required
const PANO_MAX_SIZE = 20 * 1024 * 1024; // 20 MB for a single equirectangular pano (they run large)
const ACCEPTED_MIME = ["image/jpeg", "image/png", "image/webp"]; // Allowed formats

// Photo labels — used as filenames so the backend knows which wall is which
// User uploads in order: north, south, east, west, ceiling, floor
const PHOTO_NAMES = [
  "01-north",
  "02-south",
  "03-east",
  "04-west",
  "05-ceiling",
  "06-floor",
];

// Map MIME type to file extension (for consistent naming)
const EXT_BY_MIME = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

// NOTE: the uploads directory is created on demand by the upload handlers below
// (their mkdirSync(..., { recursive: true }) creates this parent for free).
// It is deliberately NOT created at module scope: on a serverless host the
// deployment bundle is read-only, so an unconditional mkdirSync here throws
// EROFS during module import and takes the whole function down before a single
// route can run.

// Middleware: Enable CORS (browsers can POST from file://)
app.use(cors());
// Middleware: Parse JSON (for non-multipart endpoints)
app.use(express.json());
// Middleware: Serve the frontend from treeview/ so browser can load index.html
// This way http://localhost:3000 loads the UI directly from the server
app.use(express.static(path.join(__dirname, "treeview")));
// Panorama photos for dorm tours (served at /dormPhotos/...)
app.use("/dormPhotos", express.static(path.join(__dirname, "dormPhotos")));

// === GET /api/health ===
// Registered ahead of the DB gate below: a health check has to stay reachable
// when Mongo is down — reporting that is its job.
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, mongo: isConnected() ? "connected" : "disconnected" });
});

// === GET /api/mapbox-token ===
// Serves the Mapbox public token to the frontend so it stays out of source
// control. Also ahead of the DB gate — it reads an env var and touches no
// collection, so a Mongo outage shouldn't take the map down with it.
app.get("/api/mapbox-token", (_req, res) => {
  const token = process.env.MAPBOX_TOKEN;
  if (!token || token === "YOUR_MAPBOX_TOKEN_HERE") {
    return res.status(503).json({ error: "MAPBOX_TOKEN is not configured" });
  }
  res.json({ token });
});

// Gate the remaining /api routes behind a live DB connection. Previously the
// connection was opened once in start() before listen(); under a serverless
// runtime there is no startup phase, so each invocation has to ensure the
// (cached) connection itself. Failing here returns a 503 instead of crashing
// the function.
app.use("/api", async (_req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (err) {
    console.error("[db unavailable]", err.message);
    res.status(503).json({ success: false, error: "Database unavailable" });
  }
});

app.use("/api", apiRouter);

// Configure multer for file uploads
const upload = multer({
  // Store files in RAM temporarily (not on disk) — we'll write to disk ourselves after validation
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE, // Reject any file > 10MB
    files: MAX_FILES, // Reject if more than 6 files uploaded
  },
  // Custom validation: only accept image MIME types
  fileFilter: (req, file, cb) => {
    if (ACCEPTED_MIME.includes(file.mimetype)) {
      cb(null, true); // Accept file
    } else {
      cb(new Error("Only JPG, PNG, or WebP files are allowed")); // Reject file
    }
  },
});

// Separate multer instance for the single-panorama path: one file, larger cap.
const panoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PANO_MAX_SIZE, files: 1 },
  fileFilter: (req, file, cb) => {
    if (ACCEPTED_MIME.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Only JPG, PNG, or WebP files are allowed"));
  },
});

// Security: Strip out special characters to prevent path traversal attacks
// e.g., "branner" stays "branner", "br@nnér" becomes "brnnr"
// This ensures dormId and roomType can't trick us into writing to unexpected folders
function sanitize(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

// === POST /api/upload ===
// Main endpoint: receives 6 photos + metadata, validates, stores them
app.post("/api/upload", (req, res) => {
  upload.array("photos", MAX_FILES)(req, res, async (err) => {
    // If multer found an error (bad MIME, file too large, etc.), reject immediately
    if (err) {
      const status = err.code === "LIMIT_FILE_SIZE" ? 400 : 400;
      console.error("[upload error]", err.message);
      return res.status(status).json({
        success: false,
        error: err.message,
      });
    }

    // Step 2: Verify we got exactly 6 files (multer validates count, but double-check)
    const files = req.files || [];
    if (files.length !== MAX_FILES) {
      return res.status(400).json({
        success: false,
        error: `Expected ${MAX_FILES} photos, received ${files.length}`,
      });
    }

    // Step 3: Extract and sanitize the metadata from form fields
    const dormId = sanitize(req.body.dormId); // e.g., "branner"
    const roomType = sanitize(req.body.roomType); // e.g., "single"
    const schoolSlug = sanitize(req.body.schoolSlug); // empty = Stanford
    const userEmail = (req.body.userEmail || "").toString().slice(0, 200);
    // User-chosen display name for this room (free text, not a filesystem path) — trim + cap length
    const roomName = (req.body.roomName || "").toString().trim().slice(0, 60);

    // Step 4: Verify required fields are present
    if (!dormId || !roomType) {
      return res.status(400).json({
        success: false,
        error: "Missing required fields: dormId or roomType",
      });
    }

    // Step 5: Generate a unique folder for this upload batch
    const uploadId = randomUUID(); // e.g., "a3f9c1d2-4e5b-..."
    const uploadDir = path.join(UPLOADS_DIR, uploadId); // e.g., "./uploads/a3f9c1d2-..."

    try {
      // Step 6: Create the upload folder (recursive: true handles nested missing dirs)
      fs.mkdirSync(uploadDir, { recursive: true });

      // Step 7: Write each photo to disk with a standardized name
      const savedFiles = [];
      const originalNames = [];

      files.forEach((file, i) => {
        // Get file extension from MIME type (jpg for image/jpeg, etc.)
        const ext = EXT_BY_MIME[file.mimetype] || ".jpg";
        // Build filename: 01-north.jpg, 02-south.png, etc.
        const filename = PHOTO_NAMES[i] + ext;
        // Write file.buffer (in-memory bytes) to disk
        fs.writeFileSync(path.join(uploadDir, filename), file.buffer);
        // Track what we saved
        savedFiles.push(filename);
        originalNames.push(file.originalname);
      });

      // Step 8: Create a metadata.json file alongside the photos
      // This helps Phase 3 (3D processing) understand what dorm/room this upload is for
      const metadata = {
        uploadId,
        kind: "sixPhoto", // vs "pano" — tells the viewer to build a cube vs a sphere
        schoolSlug,
        dormId,
        roomType,
        roomName, // User-chosen display name (may be empty)
        userEmail,
        timestamp: new Date().toISOString(), // When the upload happened
        originalNames, // Original filenames from browser
        savedFiles, // Our standardized names (01-north.jpg, etc.)
        fileSizes: files.map((f) => f.size), // File sizes in bytes
      };

      fs.writeFileSync(
        path.join(uploadDir, "metadata.json"),
        JSON.stringify(metadata, null, 2) // Pretty-print JSON (null, 2)
      );
      await saveUploadRecord(metadata);

      // Step 9: Log successful upload (helps debug issues)
      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      console.log(
        `[${uploadId}] received 6 photos for ${dormId}/${roomType} (${(
          totalBytes /
          1024 /
          1024
        ).toFixed(2)} MB)`
      );

      // Step 10: Send success response with the uploadId
      // Browser uses uploadId to show user a reference number
      res.json({
        success: true,
        uploadId,
        message: "Photos received",
      });
    } catch (writeErr) {
      // If anything goes wrong writing to disk, return a 500 error
      console.error("[write error]", writeErr);
      res.status(500).json({
        success: false,
        error: "Failed to save photos",
      });
    }
  });
});

// === POST /api/upload-pano ===
// Alternative to /api/upload: accepts ONE equirectangular panorama instead of
// six wall photos. Stored the same way (UUID folder + metadata.json), but with
// kind:"pano" so the viewer renders an inverted sphere instead of a cube.
app.post("/api/upload-pano", (req, res) => {
  panoUpload.single("panorama")(req, res, async (err) => {
    if (err) {
      console.error("[pano upload error]", err.message);
      return res.status(400).json({ success: false, error: err.message });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, error: "No panorama image received" });
    }

    const dormId = sanitize(req.body.dormId);
    const roomType = sanitize(req.body.roomType);
    const schoolSlug = sanitize(req.body.schoolSlug); // empty = Stanford
    const userEmail = (req.body.userEmail || "").toString().slice(0, 200);
    const roomName = (req.body.roomName || "").toString().trim().slice(0, 60);
    if (!dormId || !roomType) {
      return res.status(400).json({ success: false, error: "Missing required fields: dormId or roomType" });
    }

    const uploadId = randomUUID();
    const uploadDir = path.join(UPLOADS_DIR, uploadId);

    try {
      fs.mkdirSync(uploadDir, { recursive: true });
      const ext = EXT_BY_MIME[file.mimetype] || ".jpg";
      const filename = "pano" + ext;
      fs.writeFileSync(path.join(uploadDir, filename), file.buffer);

      const metadata = {
        uploadId,
        kind: "pano",
        schoolSlug,
        dormId,
        roomType,
        roomName,
        userEmail,
        timestamp: new Date().toISOString(),
        originalNames: [file.originalname],
        savedFiles: [filename],
        fileSizes: [file.size],
      };
      fs.writeFileSync(path.join(uploadDir, "metadata.json"), JSON.stringify(metadata, null, 2));
      await saveUploadRecord(metadata);

      console.log(
        `[${uploadId}] received panorama for ${dormId}/${roomType} (${(file.size / 1024 / 1024).toFixed(2)} MB)`
      );
      res.json({ success: true, uploadId, message: "Panorama received" });
    } catch (writeErr) {
      console.error("[write error]", writeErr);
      res.status(500).json({ success: false, error: "Failed to save panorama" });
    }
  });
});

// === GET /api/uploads/:uploadId ===
// Returns metadata for a single upload so the frontend can render a share page.
app.get("/api/uploads/:uploadId", async (req, res) => {
  if (!isValidUploadId(req.params.uploadId)) {
    return res.status(400).json({ success: false, error: "Invalid upload ID" });
  }

  const meta = await getUploadRecord(req.params.uploadId);
  if (!meta) {
    return res.status(404).json({ success: false, error: "Upload not found" });
  }

  res.json({
    success: true,
    uploadId: meta.uploadId,
    kind: meta.kind || "sixPhoto",
    dormId: meta.dormId,
    roomType: meta.roomType,
    roomName: meta.roomName || "",
    userEmail: meta.userEmail,
    timestamp: meta.createdAt || meta.timestamp,
    savedFiles: meta.savedFiles,
  });
});

// === GET /api/uploads/:uploadId/photos/:filename ===
app.get("/api/uploads/:uploadId/photos/:filename", async (req, res) => {
  if (!isValidUploadId(req.params.uploadId)) {
    return res.status(400).json({ success: false, error: "Invalid upload ID" });
  }

  const meta = await getUploadRecord(req.params.uploadId);
  if (!meta) {
    return res.status(404).json({ success: false, error: "Upload not found" });
  }

  const filename = req.params.filename;
  if (!meta.savedFiles.includes(filename)) {
    return res.status(404).json({ success: false, error: "Photo not found" });
  }

  const filePath = path.join(UPLOADS_DIR, req.params.uploadId, filename);
  res.sendFile(filePath);
});

// === Startup ===
async function ensureSeeded() {
  const count = await Dorm.countDocuments();
  if (count > 0) {
    await ensureCuratedReviews();
    return;
  }

  console.log("Database empty — seeding reference data...");
  await Dorm.insertMany(buildDorms());
  await Tour.insertMany(buildTourConfigs());
  await Landmark.insertMany(LANDMARKS);
  await QuizQuestion.insertMany(QUIZ_QUESTIONS);
  await Review.insertMany(buildReviews());
  console.log("Auto-seed complete");
}

// Backfill curated review quotes on an already-seeded database without touching
// user-submitted reviews. Runs once when no curated reviews exist yet.
async function ensureCuratedReviews() {
  const curatedCount = await Review.countDocuments({ curated: true });
  if (curatedCount > 0) return;
  await Review.insertMany(buildReviews());
  console.log("Backfilled curated reviews");
}

async function start() {
  await connectDB();
  await ensureSeeded();

  app.listen(PORT, () => {
    const mapboxReady =
      Boolean(process.env.MAPBOX_TOKEN) &&
      process.env.MAPBOX_TOKEN !== "YOUR_MAPBOX_TOKEN_HERE";
    console.log(`TreeView server listening on http://localhost:${PORT}`);
    console.log(`Uploads directory: ${UPLOADS_DIR}`);
    console.log(`Mapbox: ${mapboxReady ? "configured" : "missing (set MAPBOX_TOKEN in .env)"}`);
  });
}

// Config visibility without leaking values — booleans only.
console.log({
  hasMongoUri: Boolean(process.env.MONGODB_URI),
  hasMapboxToken: Boolean(process.env.MAPBOX_TOKEN),
  hasJwtSecret: Boolean(process.env.JWT_SECRET),
  nodeEnv: process.env.NODE_ENV,
});

// Only bind a port when run directly (`node server.js`, i.e. local dev).
// When imported — as api/index.js does on Vercel — export the app instead:
// a serverless runtime supplies its own listener and expects a handler back.
// Calling listen() unconditionally, and never exporting, is what made every
// route (including /favicon.ico) fail with FUNCTION_INVOCATION_FAILED.
if (require.main === module) {
  start().catch((err) => {
    // Without this, a rejected start() became an unhandled rejection and Node
    // exited with a bare stack trace.
    console.error("[startup failed]", err.message);
    process.exit(1);
  });
}

module.exports = app;
