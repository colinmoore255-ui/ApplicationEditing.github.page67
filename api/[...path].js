import { randomBytes, createHash, scryptSync, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { neon } from "@neondatabase/serverless";
import { get, put, del } from "@vercel/blob";

export const config = { api: { bodyParser: false } };
export const maxDuration = 60;

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 10;
const SESSION_MS = 8 * 60 * 60 * 1000;
const ROLES = new Set(["Editor", "Thumbnail Editor", "PfP Editor", "All the above", "Other"]);
const PASSWORD = process.env.ADMIN_PASSWORD || "";
const PASSWORD_SALT = randomBytes(16);
const PASSWORD_HASH = PASSWORD ? scryptSync(PASSWORD, PASSWORD_SALT, 64) : null;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const send = (res, status, data, headers = {}) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(JSON.stringify(data));
};
function db() {
  if (!process.env.DATABASE_URL) throw new HttpError(503, "Database is not connected yet.");
  return neon(process.env.DATABASE_URL);
}
async function schema(sql) {
  await sql\`CREATE TABLE IF NOT EXISTS submissions (
    id BIGSERIAL PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    editor_type TEXT NOT NULL, role TEXT NOT NULL, other_role TEXT NOT NULL DEFAULT '',
    software TEXT NOT NULL, experience TEXT NOT NULL
  )\`;
  await sql\`CREATE TABLE IF NOT EXISTS application_files (
    id BIGSERIAL PRIMARY KEY, submission_id BIGINT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    original_name TEXT NOT NULL, content_type TEXT NOT NULL, blob_pathname TEXT NOT NULL UNIQUE, size BIGINT NOT NULL
  )\`;
  await sql\`CREATE TABLE IF NOT EXISTS admin_sessions (token_hash TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL)\`;
  await sql\`CREATE TABLE IF NOT EXISTS admin_login_attempts (
    ip_hash TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0, reset_at TIMESTAMPTZ NOT NULL, locked_until TIMESTAMPTZ
  )\`;
}
const hash = (value) => createHash("sha256").update(value).digest("hex");
const cookie = (token, age = SESSION_MS / 1000) => \`admin_session=\${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=\${age}\`;
function getToken(req) {
  return (req.headers.cookie || "").match(/(?:^|;\s*)admin_session=([a-f0-9]+)/)?.[1] || "";
}
async function session(req, sql) {
  const token = getToken(req);
  if (!token) throw new HttpError(401, "Please sign in to continue.");
  const tokenHash = hash(token);
  const rows = await sql\`SELECT token_hash FROM admin_sessions WHERE token_hash = \${tokenHash} AND expires_at > NOW() LIMIT 1\`;
  if (!rows.length) throw new HttpError(401, "Please sign in to continue.");
  return tokenHash;
}
async function webRequest(req) {
  const length = Number(req.headers["content-length"] || 0);
  if (length > MAX_BYTES) throw new HttpError(413, "Request is too large.");
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) headers.set(key, value.join(", "));
    else if (value !== undefined) headers.set(key, String(value));
  }
  return new Request(\`https://\${req.headers.host || "localhost"}\${req.url || "/"}\`, {
    method: req.method, headers, body: Readable.toWeb(req), duplex: "half"
  });
}
function field(form, name, limit) {
  const value = form.get(name);
  if (typeof value !== "string" || !value.trim() || value.trim().length > limit) {
    throw new HttpError(400, "A required field is empty or too long.");
  }
  return value.trim();
}
async function submit(req, res, sql) {
  if (!(req.headers["content-type"] || "").toLowerCase().startsWith("multipart/form-data;")) {
    throw new HttpError(415, "Expected a multipart form submission.");
  }
  const form = await (await webRequest(req)).formData();
  const editorType = field(form, "editorType", 200);
  const role = field(form, "role", 80);
  const otherRole = role === "Other" ? field(form, "otherRole", 120) : "";
  const software = field(form, "software", 200);
  const experience = field(form, "experience", 120);
  if (!ROLES.has(role)) throw new HttpError(400, "Choose a valid role.");

  const files = form.getAll("workFiles").filter((f) => f instanceof File && f.size > 0);
  if (!files.length || files.length > MAX_FILES) throw new HttpError(400, \`Upload between 1 and \${MAX_FILES} image or video files.\`);
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_BYTES) throw new HttpError(413, "The combined upload limit is 50 MB.");
  for (const file of files) {
    if (!file.type.startsWith("image/") && !file.type.startsWith("video/")) throw new HttpError(400, "Only image and video files are accepted.");
  }

  let submissionId;
  const uploaded = [];
  try {
    const inserted = await sql\`INSERT INTO submissions (editor_type, role, other_role, software, experience)
      VALUES (\${editorType}, \${role}, \${otherRole}, \${software}, \${experience}) RETURNING id\`;
    submissionId = inserted[0].id;
    for (const file of files) {
      const name = file.name.split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 120) || "upload";
      const pathname = \`applications/\${submissionId}/\${randomBytes(18).toString("hex")}-\${name}\`;
      await put(pathname, Buffer.from(await file.arrayBuffer()), {
        access: "private", addRandomSuffix: false, contentType: file.type || "application/octet-stream"
      });
      uploaded.push(pathname);
      await sql\`INSERT INTO application_files (submission_id, original_name, content_type, blob_pathname, size)
        VALUES (\${submissionId}, \${name}, \${file.type || "application/octet-stream"}, \${pathname}, \${file.size})\`;
    }
    send(res, 201, { ok: true, id: submissionId });
  } catch (error) {
    await Promise.all(uploaded.map((pathname) => del(pathname).catch(() => {})));
    if (submissionId) await sql\`DELETE FROM submissions WHERE id = \${submissionId}\`.catch(() => {});
    throw error;
  }
}
async function login(req, res, sql) {
  if (!PASSWORD_HASH || Buffer.byteLength(PASSWORD) < 16) throw new HttpError(503, "Admin sign-in is not configured. Set ADMIN_PASSWORD in Vercel.");
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  const ipHash = hash(\`\${PASSWORD}:\${ip}\`);
  const attempts = await sql\`SELECT attempts, reset_at, locked_until FROM admin_login_attempts WHERE ip_hash = \${ipHash} LIMIT 1\`;
  const current = attempts[0];
  if (current?.locked_until && new Date(current.locked_until).getTime() > Date.now()) throw new HttpError(429, "Too many attempts. Try again later.");

  let payload;
  try { payload = await (await webRequest(req)).json(); } catch { throw new HttpError(400, "Invalid JSON request."); }
  const candidate = scryptSync(typeof payload.password === "string" ? payload.password : "", PASSWORD_SALT, 64);
  if (!timingSafeEqual(candidate, PASSWORD_HASH)) {
    const active = current && new Date(current.reset_at).getTime() > Date.now();
    const count = active ? Number(current.attempts) + 1 : 1;
    const resetAt = active ? current.reset_at : new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const lockedUntil = count >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
    await sql\`INSERT INTO admin_login_attempts (ip_hash, attempts, reset_at, locked_until)
      VALUES (\${ipHash}, \${count}, \${resetAt}, \${lockedUntil})
      ON CONFLICT (ip_hash) DO UPDATE SET attempts = EXCLUDED.attempts, reset_at = EXCLUDED.reset_at, locked_until = EXCLUDED.locked_until\`;
    throw new HttpError(401, "Incorrect admin password.");
  }
  await sql\`DELETE FROM admin_login_attempts WHERE ip_hash = \${ipHash}\`;
  const token = randomBytes(32).toString("hex");
  await sql\`INSERT INTO admin_sessions (token_hash, expires_at) VALUES (\${hash(token)}, \${new Date(Date.now() + SESSION_MS).toISOString()})\`;
  send(res, 200, { ok: true }, { "Set-Cookie": cookie(token) });
}
async function submissions(res, sql) {
  const rows = await sql\`SELECT s.id, s.created_at AS "createdAt", s.editor_type AS "editorType", s.role,
    s.other_role AS "otherRole", s.software, s.experience, f.id AS "fileId",
    f.original_name AS name, f.content_type AS "contentType", f.size
    FROM submissions s LEFT JOIN application_files f ON f.submission_id = s.id
    ORDER BY s.id DESC, f.id ASC\`;
  const result = [];
  for (const row of rows) {
    let item = result.at(-1);
    if (!item || String(item.id) !== String(row.id)) {
      item = { id: row.id, createdAt: row.createdAt, editorType: row.editorType, role: row.role,
        otherRole: row.otherRole, software: row.software, experience: row.experience, files: [] };
      result.push(item);
    }
    if (row.fileId !== null) item.files.push({ id: row.fileId, name: row.name, contentType: row.contentType, size: Number(row.size) });
  }
  send(res, 200, { submissions: result });
}
async function download(req, res, sql, id) {
  await session(req, sql);
  const rows = await sql\`SELECT original_name AS name, blob_pathname AS pathname FROM application_files WHERE id = \${id} LIMIT 1\`;
  if (!rows.length) throw new HttpError(404, "File not found.");
  const blob = await get(rows[0].pathname, { access: "private" });
  if (!blob || blob.statusCode !== 200) throw new HttpError(404, "File not found.");
  const name = String(rows[0].name).replace(/[\r\n"]/g, "_");
  res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": \`attachment; filename="\${name}"\`,
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  Readable.fromWeb(blob.stream).pipe(res);
}

export default async function handler(req, res) {
  try {
    const url = new URL(req.url || "/", \`https://\${req.headers.host || "localhost"}\`);
    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, { ok: true, databaseConfigured: Boolean(process.env.DATABASE_URL),
        blobConfigured: Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID),
        adminConfigured: Boolean(PASSWORD && Buffer.byteLength(PASSWORD) >= 16) });
    }
    const sql = db();
    await schema(sql);
    if (req.method === "POST" && url.pathname === "/api/submissions") return await submit(req, res, sql);
    if (req.method === "POST" && url.pathname === "/api/admin/login") return await login(req, res, sql);
    if (req.method === "POST" && url.pathname === "/api/admin/logout") {
      const tokenHash = await session(req, sql);
      await sql\`DELETE FROM admin_sessions WHERE token_hash = \${tokenHash}\`;
      return send(res, 200, { ok: true }, { "Set-Cookie": cookie("", 0) });
    }
    if (req.method === "GET" && url.pathname === "/api/admin/submissions") {
      await session(req, sql);
      return await submissions(res, sql);
    }
    const match = url.pathname.match(/^\/api\/admin\/files\/(\d+)$/);
    if (req.method === "GET" && match) return await download(req, res, sql, match[1]);
    throw new HttpError(404, "Not found.");
  } catch (error) {
    if (res.headersSent) return res.destroy(error);
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error("Application API error:", error);
    send(res, status, { error: status === 500 ? "The server could not complete the request." : error.message });
  }
}
