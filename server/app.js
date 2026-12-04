import express from "express";
import cors from "cors";
import multer from "multer";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { v4 as uuidv4 } from "uuid";

import { registerUser, loginUser, verifyToken } from "./users.js";
import { isValidUsername, isValidPassword } from "./validation.js";
import { UserError } from "./errors.js";
import { UPLOADS_DIR } from "./paths.js";

const MIME_TO_EXT = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

// The Express application: security headers, CORS, the register/login/upload
// routes and the error handlers. It does not listen on a port, so a test can
// start it wherever it likes. `authLimit` and `uploadLimit` are the real
// limits by default and can be raised by tests that need many requests.
export function createApp({
  store,
  clientOrigin,
  uploadsDir = UPLOADS_DIR,
  authLimit = 10,
  uploadLimit = 30,
}) {
  const app = express();
  app.disable("x-powered-by");

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    })
  );
  app.use(cors({ origin: clientOrigin }));
  app.use(express.json());
  app.use("/uploads", express.static(uploadsDir));

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: authLimit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many attempts, please try again later" },
  });

  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: uploadLimit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many uploads, please try again later" },
  });

  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadsDir,
      filename: (req, file, cb) => {
        const ext = MIME_TO_EXT[file.mimetype] || "";
        cb(null, `${uuidv4()}${ext}`);
      },
    }),
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (MIME_TO_EXT[file.mimetype]) {
        cb(null, true);
      } else {
        cb(new Error("Only JPEG, PNG, and WEBP images are allowed"));
      }
    },
  });

  app.post("/auth/register", authLimiter, async (req, res) => {
    const { username, password } = req.body || {};

    if (!isValidUsername(username)) {
      return res.status(400).json({ error: "Username must be 3-20 characters (letters, numbers, _ or -)" });
    }
    if (!isValidPassword(password)) {
      return res.status(400).json({ error: "Password must be at least 8 characters" });
    }

    const token = await registerUser(username, password);
    res.json({ token, username });
  });

  app.post("/auth/login", authLimiter, async (req, res) => {
    const { username, password } = req.body || {};

    if (typeof username !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "Username and password required" });
    }

    const token = await loginUser(username, password);
    res.json({ token, username });
  });

  function authenticate(req, res, next) {
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : null;

    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }
    try {
      req.user = verifyToken(token);
      next();
    } catch {
      res.status(401).json({ error: "Invalid or expired token" });
    }
  }

  app.post("/upload", uploadLimiter, authenticate, (req, res) => {
    upload.single("image")(req, res, (error) => {
      if (error) {
        return res.status(400).json({ error: error.message });
      }
      if (!req.file) {
        return res.status(400).json({ error: "No image provided" });
      }

      store.recordUpload(req.file.filename, req.user.username);

      res.json({ imageUrl: `/uploads/${req.file.filename}` });
    });
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);

    if (err instanceof UserError) {
      return res.status(err.status).json({ error: err.message });
    }
    if (err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON" });
    }
    if (err.type === "entity.too.large") {
      return res.status(413).json({ error: "Request body too large" });
    }

    console.error(`${req.method} ${req.path} failed:`, err);
    res.status(500).json({ error: "Internal server error" });
  });

  app.use((req, res) => res.status(404).json({ error: "Not found" }));

  return app;
}
