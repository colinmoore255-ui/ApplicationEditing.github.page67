import { randomBytes, randomUUID, createHash, scryptSync, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { get, put, del, list } from "@vercel/blob";

export const config = { api: { bodyParser: false } };
export const maxDuration = 60;

const MAX_BYTES = 4 * 1024 * 1024;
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
const sha = (value) => createHash("sha256").update(value).digest("hex");
const cookie = (token, age = SESSION_MS / 1000) => \`admin_session=\${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=\${age}\`;
const tokenFrom = (req) => (req.headers.cookie || "").match(/(?:^|;\s*)admin_session=([a-f0-9]+)/)?.[1] || "";

async function readJson(pathname) {
  const result = await get(pathname, { access: "private" });
  if (!result || result.statusCode !== 200) return null;
  return new Response(result.stream).json();
}
async function writeJson(pathname, value) {
  await put(pathname, JSON.stringify(value), {
    access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json"
  });
}
async function applicationMetadata() {
  const found = [];
  let cursor;
  do {
    const page = await list({ prefix: "applications/", limit: 1000, ...(cursor ? { cursor } : {}) });
    found.push(...page.blobs.filter((blob) => blob.pathname.endsWith("/submission.json")));
    cursor = page.cursor;
  } while (cursor);
  const records = await Promise.all(found.map((blob) => readJson(blob.pathname)));
  return records.filter(Boolean).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}
async function requireSession(req) {
  const token = tokenFrom(req);
  if (!token) throw new HttpError(401, "Please sign in to continue.");
  const pathname = \`sessions/\${sha(token)}.json\`;
  const record = await readJson(pathname);
  if (!record || new Date(record.expiresAt).getTime() <= Date.now()) {
    if (record) await del(pathname).catch(() => {});
    throw new HttpError(401, "Please sign in to continue.");
  }
  return pathname;
}
async function webRequest(req) {
  const length = Number(req.headers["content-length"] || 0);
  if (length > MAX_BYTES) throw new HttpError(413, "Request is too large. The total upload limit is 4 MB.");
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
async function submit(req, res) {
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
  const files = form.getAll("workFiles").filter((file) => file instanceof File && file.size > 0);
  if (!files.length || files.length > MAX_FILES) throw new HttpError(400, \`Upload between 1 and \${MAX_FILES} image or video files.\`);
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES) throw new HttpError(413, "The combined upload limit is 4 MB.");
  for (const file of files) {
    if (!file.type.startsWith("image/") && !file.type.startsWith("video/")) throw new HttpError(400, "Only image and video files are accepted.");
  }

  const id = randomUUID();
  const uploaded = [];
  const savedFiles = [];
  try {
    for (const file of files) {
      const name = file.name.split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 120) || "upload";
      const fileId = randomUUID();
      const pathname = \`applications/\${id}/files/\${fileId}-\${name}\`;
      await put(pathname, Buffer.from(await file.arrayBuffer()), {
        access: "private", addRandomSuffix: false, contentType: file.type || "application/octet-stream"
      });
      uploaded.push(pathname);
      savedFiles.push({ id: fileId, name, contentType: file.type || "application/octet-stream", size: file.size, pathname });
    }
    const record = { id, createdAt: new Date().toISOString(), editorType, role, otherRole, software, experience, files: savedFiles };
    await writeJson(\`applications/\${id}/submission.json\`, record);
    send(res, 201, { ok: true, id });
  } catch (error) {
    await Promise.all(uploaded.map((pathname) => del(pathname).catch(() => {})));
    throw error;
  }
}
async function login(req, res) {
  if (!PASSWORD_HASH || Buffer.byteLength(PASSWORD) < 16) {
    throw new HttpError(503, "Admin sign-in is not configured. Set ADMIN_PASSWORD in Vercel.");
  }
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  const ipHash = sha(\`\${PASSWORD}:\${ip}\`);
  const attemptPath = \`login-attempts/\${ipHash}.json\`;
  const current = await readJson(attemptPath);
  if (current?.lockedUntil && new Date(current.lockedUntil).getTime() > Date.now()) {
    throw new HttpError(429, "Too many attempts. Try again later.");
  }
  let payload;
  try { payload = await (await webRequest(req)).json(); } catch { throw new HttpError(400, "Invalid JSON request."); }
  const candidate = scryptSync(typeof payload.password === "string" ? payload.password : "", PASSWORD_SALT, 64);
  if (!timingSafeEqual(candidate, PASSWORD_HASH)) {
    const active = current && new Date(current.resetAt).getTime() > Date.now();
    const attempts = active ? current.attempts + 1 : 1;
    await writeJson(attemptPath, {
      attempts,
      resetAt: active ? current.resetAt : new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      lockedUntil: attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null
    });
    throw new HttpError(401, "Incorrect admin password.");
  }
  await del(attemptPath).catch(() => {});
  const token = randomBytes(32).toString("hex");
  await writeJson(\`sessions/\${sha(token)}.json\`, { expiresAt: new Date(Date.now() + SESSION_MS).toISOString() });
  send(res, 200, { ok: true }, { "Set-Cookie": cookie(token) });
}
async function listSubmissions(res) {
  const records = await applicationMetadata();
  send(res, 200, {
    submissions: records.map(({ files, ...record }) => ({
      ...record,
      files: files.map(({ pathname, ...file }) => file)
    }))
  });
}
async function download(req, res, fileId) {
  await requireSession(req);
  const records = await applicationMetadata();
  const file = records.flatMap((record) => record.files).find((item) => item.id === fileId);
  if (!file) throw new HttpError(404, "File not found.");
  const blob = await get(file.pathname, { access: "private" });
  if (!blob || blob.statusCode !== 200) throw new HttpError(404, "File not found.");
  const name = String(file.name).replace(/[\r\n"]/g, "_");
  res.writeHead(200, {
    "Content-Type": file.contentType || "application/octet-stream",
    "Content-Disposition": \`attachment; filename="\${name}"\`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff"
  });
  Readable.fromWeb(blob.stream).pipe(res);
}
export default async function handler(req, res) {
  try {
    const url = new URL(req.url || "/", \`https://\${req.headers.host || "localhost"}\`);
    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, {
        ok: true,
        blobConfigured: Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID),
        adminConfigured: Boolean(PASSWORD && Buffer.byteLength(PASSWORD) >= 16)
      });
    }
    if (req.method === "POST" && url.pathname === "/api/submissions") return await submit(req, res);
    if (req.method === "POST" && url.pathname === "/api/admin/login") return await login(req, res);
    if (req.method === "POST" && url.pathname === "/api/admin/logout") {
      const pathname = await requireSession(req);
      await del(pathname);
      return send(res, 200, { ok: true }, { "Set-Cookie": cookie("", 0) });
    }
    if (req.method === "GET" && url.pathname === "/api/admin/submissions") {
      await requireSession(req);
      return await listSubmissions(res);
    }
    const match = url.pathname.match(/^\/api\/admin\/files\/([a-f0-9-]+)$/i);
    if (req.method === "GET" && match) return await download(req, res, match[1]);
    throw new HttpError(404, "Not found.");
  } catch (error) {
    if (res.headersSent) return res.destroy(error);
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error("Application API error:", error);
    send(res, status, { error: status === 500 ? "The server could not complete the request." : error.message });
  }
}
