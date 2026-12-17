import { createServer } from "node:http";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmod, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDirectory = path.join(root, "dist");
const dataDirectory = path.resolve(process.env.DATA_DIR || path.join(root, "data"));
const uploadDirectory = path.join(dataDirectory, "uploads");
const databasePath = path.join(dataDirectory, "submissions.sqlite");
const port = Number(process.env.PORT || 8000);
const maxRequestBytes = 50 * 1024 * 1024;
const maxFiles = 10;
const adminPassword = process.env.ADMIN_PASSWORD;
const sessions = new Map();
const loginFailures = new Map();
const submissionCounts = new Map();
const sessionLifetimeMs = 8 * 60 * 60 * 1000;

if (!adminPassword || Buffer.byteLength(adminPassword) < 16) {
  console.error("Set ADMIN_PASSWORD to a strong password of at least 16 characters before starting.");
  process.exit(1);
}

await mkdir(uploadDirectory, { recursive: true, mode: 0o700 });
await chmod(dataDirectory, 0o700);
await chmod(uploadDirectory, 0o700);
const database = new DatabaseSync(databasePath);
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    editor_type TEXT NOT NULL,
    role TEXT NOT NULL,
    other_role TEXT NOT NULL,
    software TEXT NOT NULL,
    experience TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    original_name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    storage_name TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL
  );
`);

const passwordSalt = randomBytes(16);
const passwordHash = scryptSync(adminPassword, passwordSalt, 64);
const roles = new Set(["Editor", "Thumbnail Editor", "PfP Editor", "All the above", "Other"]);
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/index.css", ["index.css", "text/css; charset=utf-8"]],
  ["/index.js", ["index.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["index.css", "text/css; charset=utf-8"]],
  ["/app.js", ["index.js", "text/javascript; charset=utf-8"]],
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sendJson = (response, status, value, headers = {}) => {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(value));
};

const readBody = async (request, limit) => {
  const declaredLength = Number(request.headers["content-length"] || 0);
  if (declaredLength > limit) throw new HttpError(413, "Request is too large.");

  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new HttpError(413, "Request is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
};

const readJson = async (request, limit = 4096) => {
  const body = await readBody(request, limit);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON request.");
  }
};

const textField = (form, name, maxLength) => {
  const value = form.get(name);
  if (typeof value !== "string") throw new HttpError(400, "Complete all required fields.");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new HttpError(400, "A required field is empty or too long.");
  }
  return trimmed;
};

const safeClientKey = (request) => request.socket.remoteAddress || "unknown";

const checkSubmissionLimit = (request) => {
  const key = safeClientKey(request);
  const now = Date.now();
  const record = submissionCounts.get(key);
  if (!record || record.resetAt <= now) {
    submissionCounts.set(key, { count: 1, resetAt: now + 60 * 60 * 1000 });
    return;
  }
  if (record.count >= 5) throw new HttpError(429, "Too many submissions. Try again later.");
  record.count += 1;
};

const requireSession = (request) => {
  const cookies = request.headers.cookie || "";
  const token = cookies.match(/(?:^|;\s*)admin_session=([a-f0-9]+)/)?.[1];
  const expiresAt = token && sessions.get(token);
  if (!expiresAt || expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    throw new HttpError(401, "Please sign in to continue.");
  }
  return token;
};

const secureHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
};

const handleSubmission = async (request, response) => {
  checkSubmissionLimit(request);
  const contentType = request.headers["content-type"] || "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data;")) {
    throw new HttpError(415, "Expected a multipart form submission.");
  }

  const body = await readBody(request, maxRequestBytes);
  const formRequest = new Request("http://localhost/", {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
  const form = await formRequest.formData();
  const editorType = textField(form, "editorType", 200);
  const role = textField(form, "role", 80);
  const otherRole = role === "Other" ? textField(form, "otherRole", 120) : "";
  const software = textField(form, "software", 200);
  const experience = textField(form, "experience", 120);
  if (!roles.has(role)) throw new HttpError(400, "Choose a valid role.");

  const uploads = form.getAll("workFiles").filter((file) => file instanceof File && file.size > 0);
  if (uploads.length === 0 || uploads.length > maxFiles) {
    throw new HttpError(400, `Upload between 1 and ${maxFiles} image or video files.`);
  }
  const totalBytes = uploads.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > maxRequestBytes) throw new HttpError(413, "The combined upload limit is 50 MB.");
  for (const file of uploads) {
    if (!file.type.startsWith("image/") && !file.type.startsWith("video/")) {
      throw new HttpError(400, "Only image and video files are accepted.");
    }
  }

  const savedFiles = [];
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = database.prepare(`
      INSERT INTO submissions (created_at, editor_type, role, other_role, software, experience)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(new Date().toISOString(), editorType, role, otherRole, software, experience);
    const submissionId = Number(result.lastInsertRowid);
    const insertFile = database.prepare(`
      INSERT INTO files (submission_id, original_name, content_type, storage_name, size)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const file of uploads) {
      const storageName = randomBytes(24).toString("hex");
      const originalName = file.name.split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 120) || "upload";
      await writeFile(path.join(uploadDirectory, storageName), Buffer.from(await file.arrayBuffer()), {
        flag: "wx",
        mode: 0o600,
      });
      savedFiles.push(storageName);
      insertFile.run(submissionId, originalName, file.type, storageName, file.size);
    }
    database.exec("COMMIT");
    sendJson(response, 201, { ok: true, id: submissionId });
  } catch (error) {
    database.exec("ROLLBACK");
    await Promise.all(savedFiles.map((name) => unlink(path.join(uploadDirectory, name)).catch(() => {})));
    throw error;
  }
};

const handleLogin = async (request, response) => {
  const address = safeClientKey(request);
  const now = Date.now();
  const failure = loginFailures.get(address);
  if (failure?.lockedUntil > now) throw new HttpError(429, "Too many attempts. Try again later.");

  const payload = await readJson(request);
  const candidate = typeof payload.password === "string" ? payload.password : "";
  const candidateHash = scryptSync(candidate, passwordSalt, 64);
  const matches = timingSafeEqual(candidateHash, passwordHash);
  if (!matches) {
    const current = failure?.resetAt > now ? failure : { count: 0, resetAt: now + 15 * 60 * 1000 };
    current.count += 1;
    if (current.count >= 5) current.lockedUntil = now + 15 * 60 * 1000;
    loginFailures.set(address, current);
    throw new HttpError(401, "Incorrect admin password.");
  }

  loginFailures.delete(address);
  const token = randomBytes(32).toString("hex");
  sessions.set(token, now + sessionLifetimeMs);
  const secure = process.env.NODE_ENV === "production" || process.env.COOKIE_SECURE === "true";
  sendJson(response, 200, { ok: true }, {
    "Set-Cookie": `admin_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetimeMs / 1000}${secure ? "; Secure" : ""}`,
  });
};

const listSubmissions = (response) => {
  const rows = database.prepare(`
    SELECT s.id, s.created_at AS createdAt, s.editor_type AS editorType, s.role,
           s.other_role AS otherRole, s.software, s.experience,
           f.id AS fileId, f.original_name AS name, f.content_type AS contentType, f.size
    FROM submissions s
    LEFT JOIN files f ON f.submission_id = s.id
    ORDER BY s.id DESC, f.id ASC
  `).all();

  const submissions = [];
  for (const row of rows) {
    let submission = submissions.at(-1);
    if (!submission || submission.id !== row.id) {
      submission = {
        id: row.id,
        createdAt: row.createdAt,
        editorType: row.editorType,
        role: row.role,
        otherRole: row.otherRole,
        software: row.software,
        experience: row.experience,
        files: [],
      };
      submissions.push(submission);
    }
    if (row.fileId !== null) {
      submission.files.push({
        id: row.fileId,
        name: row.name,
        contentType: row.contentType,
        size: row.size,
      });
    }
  }
  sendJson(response, 200, { submissions });
};

const serveFile = async (request, response, fileId) => {
  requireSession(request);
  const file = database.prepare(`
    SELECT original_name AS name, storage_name AS storageName
    FROM files WHERE id = ?
  `).get(Number(fileId));
  if (!file) throw new HttpError(404, "File not found.");
  const filePath = path.join(uploadDirectory, file.storageName);
  await stat(filePath);
  const content = await readFile(filePath);
  const downloadName = encodeURIComponent(file.name).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  response.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": content.length,
    "Content-Disposition": `attachment; filename*=UTF-8''${downloadName}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(content);
};

const server = createServer(async (request, response) => {
  for (const [name, value] of Object.entries(secureHeaders)) response.setHeader(name, value);

  try {
    const url = new URL(request.url, "http://localhost");
    if (request.method === "GET" && assets.has(url.pathname)) {
      const [assetPath, contentType] = assets.get(url.pathname);
      const content = await readFile(path.join(publicDirectory, assetPath));
      response.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-cache" });
      response.end(content);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/submissions") {
      await handleSubmission(request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/admin/login") {
      await handleLogin(request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/admin/logout") {
      const token = requireSession(request);
      sessions.delete(token);
      sendJson(response, 200, { ok: true }, {
        "Set-Cookie": "admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/admin/submissions") {
      requireSession(request);
      listSubmissions(response);
      return;
    }
    const fileMatch = url.pathname.match(/^\/api\/admin\/files\/(\d+)$/);
    if (request.method === "GET" && fileMatch) {
      await serveFile(request, response, fileMatch[1]);
      return;
    }
    throw new HttpError(404, "Not found.");
  } catch (error) {
    if (response.headersSent) {
      response.destroy(error);
      return;
    }
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    sendJson(response, status, {
      error: status === 500 ? "The server could not complete the request." : error.message,
    });
  }
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Editor application server listening on port ${port}.`);
});

const shutdown = () => {
  server.close(() => {
    database.close();
    process.exit(0);
  });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
