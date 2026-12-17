import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { neon, Pool } from "@neondatabase/serverless";
import { get, head } from "@vercel/blob";
import { handleUpload } from "@vercel/blob/client";

const maxFileBytes = 50 * 1024 * 1024;
const maxFiles = 10;
const maxRequestBytes = 50 * 1024 * 1024;
const sessionLifetimeSeconds = 8 * 60 * 60;
const roles = new Set(["Editor", "Thumbnail Editor", "PfP Editor", "All the above", "Other"]);
const secureHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let sql;
let pool;
let schemaPromise;
const database = () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured.");
  sql ??= neon(process.env.DATABASE_URL);
  return sql;
};
const databasePool = () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured.");
  pool ??= new Pool({ connectionString: process.env.DATABASE_URL });
  return pool;
};

const ensureSchema = async () => {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const query = database();
      await query`
        CREATE TABLE IF NOT EXISTS submissions (
          id BIGSERIAL PRIMARY KEY,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          editor_type TEXT NOT NULL,
          role TEXT NOT NULL,
          other_role TEXT NOT NULL,
          software TEXT NOT NULL,
          experience TEXT NOT NULL
        )
      `;
      await query`
        CREATE TABLE IF NOT EXISTS pending_uploads (
          pathname TEXT PRIMARY KEY,
          batch_id UUID NOT NULL,
          original_name TEXT NOT NULL,
          content_type TEXT NOT NULL,
          size BIGINT NOT NULL,
          uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          submission_id BIGINT REFERENCES submissions(id)
        )
      `;
      await query`
        CREATE TABLE IF NOT EXISTS files (
          id BIGSERIAL PRIMARY KEY,
          submission_id BIGINT NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
          original_name TEXT NOT NULL,
          content_type TEXT NOT NULL,
          pathname TEXT NOT NULL UNIQUE,
          size BIGINT NOT NULL
        )
      `;
      await query`
        CREATE TABLE IF NOT EXISTS request_limits (
          scope TEXT NOT NULL,
          subject TEXT NOT NULL,
          count INTEGER NOT NULL,
          bytes BIGINT NOT NULL DEFAULT 0,
          reset_at TIMESTAMPTZ NOT NULL,
          PRIMARY KEY (scope, subject)
        )
      `;
      await query`
        ALTER TABLE request_limits ADD COLUMN IF NOT EXISTS bytes BIGINT NOT NULL DEFAULT 0
      `;
      await query`
        CREATE TABLE IF NOT EXISTS login_failures (
          subject TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          reset_at TIMESTAMPTZ NOT NULL,
          locked_until TIMESTAMPTZ
        )
      `;
      await query`
        CREATE TABLE IF NOT EXISTS admin_sessions (
          token_hash TEXT PRIMARY KEY,
          expires_at TIMESTAMPTZ NOT NULL
        )
      `;
    })().catch((error) => {
      schemaPromise = undefined;
      throw error;
    });
  }
  await schemaPromise;
};

const hash = (value) => createHash("sha256").update(value).digest("hex");
const safeClientKey = (request) => {
  return request.headers.get("x-real-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
    "unknown";
};
const textField = (payload, name, maxLength) => {
  const value = payload?.[name];
  if (typeof value !== "string") throw new HttpError(400, "Complete all required fields.");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new HttpError(400, "A required field is empty or too long.");
  }
  return trimmed;
};
const sanitizeName = (value) =>
  value.split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 120) || "upload";
const parseJson = async (request, limit = 16 * 1024) => {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > limit) throw new HttpError(413, "Request is too large.");
  try {
    const text = await request.text();
    if (Buffer.byteLength(text) > limit) throw new HttpError(413, "Request is too large.");
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid JSON request.");
  }
};
const json = (value, status = 200, headers = {}) =>
  Response.json(value, {
    status,
    headers: { ...secureHeaders, "Cache-Control": "no-store", ...headers },
  });
const getAdminPassword = () => {
  const password = process.env.ADMIN_PASSWORD;
  if (!password || Buffer.byteLength(password) < 16) {
    throw new Error("ADMIN_PASSWORD must contain at least 16 characters.");
  }
  return password;
};
let configuredPasswordHash;
const getConfiguredPasswordHash = (password) => {
  if (!configuredPasswordHash) {
    const salt = Buffer.from(hash(password).slice(0, 32), "hex");
    configuredPasswordHash = scryptSync(password, salt, 64);
  }
  return configuredPasswordHash;
};
const safeAddressHash = (request) => hash(`${getAdminPassword()}:${safeClientKey(request)}`);
const secureCookie = () =>
  process.env.NODE_ENV === "production" || process.env.VERCEL === "1" ? "; Secure" : "";

const applyRateLimit = async (scope, subject, limit, byteIncrement = 0, byteLimit = 0) => {
  const rows = await database()`
    INSERT INTO request_limits (scope, subject, count, bytes, reset_at)
    VALUES (${scope}, ${subject}, 1, ${byteIncrement}, now() + interval '1 hour')
    ON CONFLICT (scope, subject) DO UPDATE
    SET count = CASE
          WHEN request_limits.reset_at <= now() THEN 1
          ELSE request_limits.count + 1
        END,
        bytes = CASE
          WHEN request_limits.reset_at <= now() THEN ${byteIncrement}
          ELSE request_limits.bytes + ${byteIncrement}
        END,
        reset_at = CASE
          WHEN request_limits.reset_at <= now() THEN now() + interval '1 hour'
          ELSE request_limits.reset_at
        END
    WHERE request_limits.reset_at <= now() OR (
      request_limits.count < ${limit}
      AND request_limits.bytes + ${byteIncrement} <= ${byteLimit}
    )
    RETURNING count
  `;
  if (rows.length === 0) throw new HttpError(429, "Too many requests. Try again later.");
};

const requireSession = async (request) => {
  const token = request.headers.get("cookie")?.match(/(?:^|;\s*)admin_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  if (!token) throw new HttpError(401, "Please sign in to continue.");
  const rows = await database()`
    SELECT 1 FROM admin_sessions
    WHERE token_hash = ${hash(token)} AND expires_at > now()
  `;
  if (rows.length === 0) throw new HttpError(401, "Please sign in to continue.");
  return token;
};

const handleUploadRequest = async (request) => {
  if (!process.env.BLOB_READ_WRITE_TOKEN) throw new Error("BLOB_READ_WRITE_TOKEN is not configured.");
  const body = await parseJson(request);
  const result = await handleUpload({
    body,
    request,
    onBeforeGenerateToken: async (_pathname, clientPayload) => {
      let payload;
      try {
        payload = JSON.parse(clientPayload || "");
      } catch {
        throw new HttpError(400, "Invalid upload details.");
      }
      if (
        typeof payload.batchId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.batchId) ||
        typeof payload.name !== "string" ||
        typeof payload.contentType !== "string" ||
        !/^(image|video)\//.test(payload.contentType) ||
        !Number.isSafeInteger(payload.size) ||
        payload.size < 1 ||
        payload.size > maxFileBytes
      ) {
        throw new HttpError(400, "Only image and video files up to 50 MB are accepted.");
      }
      await applyRateLimit("upload", safeAddressHash(request), 50, payload.size, maxRequestBytes * 5);
      return {
        allowedContentTypes: [payload.contentType],
        maximumSizeInBytes: payload.size,
        addRandomSuffix: true,
        tokenPayload: JSON.stringify({
          batchId: payload.batchId,
          name: sanitizeName(payload.name),
          contentType: payload.contentType,
          size: payload.size,
        }),
      };
    },
    onUploadCompleted: async ({ blob, tokenPayload }) => {
      let payload;
      try {
        payload = JSON.parse(tokenPayload || "");
      } catch {
        throw new Error("The upload token did not contain valid file details.");
      }
      const metadata = await head(blob.pathname);
      if (
        metadata.size < 1 ||
        metadata.size > maxFileBytes ||
        metadata.size !== payload.size ||
        metadata.contentType !== payload.contentType
      ) {
        throw new Error("The uploaded file did not match its allowed type or size.");
      }
      await ensureSchema();
      await database()`
        INSERT INTO pending_uploads (pathname, batch_id, original_name, content_type, size)
        VALUES (${blob.pathname}, ${payload.batchId}, ${payload.name}, ${metadata.contentType}, ${metadata.size})
        ON CONFLICT (pathname) DO NOTHING
      `;
    },
  });
  return json(result);
};

const handleSubmission = async (request) => {
  await applyRateLimit("submission", safeAddressHash(request), 5);
  const payload = await parseJson(request);
  const editorType = textField(payload, "editorType", 200);
  const role = textField(payload, "role", 80);
  const otherRole = role === "Other" ? textField(payload, "otherRole", 120) : "";
  const software = textField(payload, "software", 200);
  const experience = textField(payload, "experience", 120);
  if (!roles.has(role)) throw new HttpError(400, "Choose a valid role.");
  if (
    typeof payload.batchId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.batchId) ||
    !Array.isArray(payload.files) ||
    payload.files.length === 0 ||
    payload.files.length > maxFiles ||
    payload.files.some((pathname) => typeof pathname !== "string" || pathname.length > 512) ||
    new Set(payload.files).size !== payload.files.length
  ) {
    throw new HttpError(400, `Upload between 1 and ${maxFiles} image or video files.`);
  }

  await ensureSchema();
  const client = await databasePool().connect();
  try {
    await client.query("BEGIN");
    const uploads = await client.query(
      `SELECT pathname, original_name, content_type, size
       FROM pending_uploads
       WHERE batch_id = $1::uuid
         AND pathname = ANY($2::text[])
         AND submission_id IS NULL
       FOR UPDATE`,
      [payload.batchId, payload.files],
    );
    if (uploads.rowCount !== payload.files.length) {
      throw new HttpError(400, "One or more uploaded files are missing or have already been submitted.");
    }
    const totalBytes = uploads.rows.reduce((total, file) => total + Number(file.size), 0);
    if (totalBytes > maxRequestBytes) {
      throw new HttpError(413, "The combined upload limit is 50 MB.");
    }

    const submission = await client.query(
      `INSERT INTO submissions (editor_type, role, other_role, software, experience)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [editorType, role, otherRole, software, experience],
    );
    const submissionId = submission.rows[0].id;
    for (const file of uploads.rows) {
      await client.query(
        `INSERT INTO files (submission_id, original_name, content_type, pathname, size)
         VALUES ($1, $2, $3, $4, $5)`,
        [submissionId, file.original_name, file.content_type, file.pathname, file.size],
      );
    }
    await client.query(
      `DELETE FROM pending_uploads
       WHERE batch_id = $1::uuid AND pathname = ANY($2::text[])`,
      [payload.batchId, payload.files],
    );
    await client.query("COMMIT");
    return json({ ok: true, id: Number(submissionId) }, 201);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const handleLogin = async (request) => {
  const addressHash = safeAddressHash(request);
  await ensureSchema();
  const failures = await database()`
    SELECT locked_until > now() AS locked
    FROM login_failures
    WHERE subject = ${addressHash}
  `;
  if (failures[0]?.locked) throw new HttpError(429, "Too many attempts. Try again later.");

  const payload = await parseJson(request);
  const candidate = typeof payload.password === "string" ? payload.password : "";
  const password = getAdminPassword();
  const salt = Buffer.from(hash(password).slice(0, 32), "hex");
  const candidateHash = scryptSync(candidate, salt, 64);
  if (!timingSafeEqual(candidateHash, getConfiguredPasswordHash(password))) {
    await database()`
      INSERT INTO login_failures (subject, count, reset_at, locked_until)
      VALUES (${addressHash}, 1, now() + interval '15 minutes', NULL)
      ON CONFLICT (subject) DO UPDATE
      SET count = CASE
            WHEN login_failures.reset_at <= now() THEN 1
            ELSE login_failures.count + 1
          END,
          reset_at = CASE
            WHEN login_failures.reset_at <= now() THEN now() + interval '15 minutes'
            ELSE login_failures.reset_at
          END,
          locked_until = CASE
            WHEN login_failures.reset_at <= now() THEN NULL
            WHEN login_failures.count + 1 >= 5 THEN now() + interval '15 minutes'
            ELSE login_failures.locked_until
          END
    `;
    throw new HttpError(401, "Incorrect admin password.");
  }

  await database()`
    DELETE FROM login_failures WHERE subject = ${addressHash}
  `;
  await database()`DELETE FROM admin_sessions WHERE expires_at <= now()`;
  const token = randomBytes(32).toString("hex");
  await database()`
    INSERT INTO admin_sessions (token_hash, expires_at)
    VALUES (${hash(token)}, now() + interval '8 hours')
  `;
  return json(
    { ok: true },
    200,
    {
      "Set-Cookie": `admin_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetimeSeconds}${secureCookie()}`,
    },
  );
};

const listSubmissions = async () => {
  const rows = await database()`
    SELECT s.id, s.created_at AS "createdAt", s.editor_type AS "editorType", s.role,
           s.other_role AS "otherRole", s.software, s.experience,
           f.id AS "fileId", f.original_name AS name, f.content_type AS "contentType", f.size
    FROM submissions s
    LEFT JOIN files f ON f.submission_id = s.id
    ORDER BY s.id DESC, f.id ASC
  `;
  const submissions = [];
  for (const row of rows) {
    let submission = submissions.at(-1);
    if (!submission || submission.id !== Number(row.id)) {
      submission = {
        id: Number(row.id),
        createdAt: new Date(row.createdAt).toISOString(),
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
        id: Number(row.fileId),
        name: row.name,
        contentType: row.contentType,
        size: Number(row.size),
      });
    }
  }
  return json({ submissions });
};

const serveFile = async (fileId) => {
  const rows = await database()`
    SELECT original_name AS name, pathname
    FROM files WHERE id = ${Number(fileId)}
  `;
  const file = rows[0];
  if (!file) throw new HttpError(404, "File not found.");
  const result = await get(file.pathname, { access: "private" });
  if (!result || result.statusCode !== 200) throw new HttpError(404, "File not found.");
  const downloadName = encodeURIComponent(file.name).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return new Response(result.stream, {
    status: 200,
    headers: {
      ...secureHeaders,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${downloadName}`,
      "Cache-Control": "private, no-store",
    },
  });
};

export default async function handler(request) {
  try {
    await ensureSchema();
    const url = new URL(request.url);
    const pathname = url.pathname === "/api"
      ? `/api/${url.searchParams.get("path") || ""}`
      : url.pathname;
    if (request.method === "POST" && pathname === "/api/uploads") {
      return await handleUploadRequest(request);
    }
    if (request.method === "POST" && pathname === "/api/submissions") {
      return await handleSubmission(request);
    }
    if (request.method === "POST" && pathname === "/api/admin/login") {
      return await handleLogin(request);
    }
    if (request.method === "POST" && pathname === "/api/admin/logout") {
      const token = await requireSession(request);
      await database()`DELETE FROM admin_sessions WHERE token_hash = ${hash(token)}`;
      return json(
        { ok: true },
        200,
        { "Set-Cookie": `admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie()}` },
      );
    }
    if (request.method === "GET" && pathname === "/api/admin/submissions") {
      await requireSession(request);
      return await listSubmissions();
    }
    const fileMatch = pathname.match(/^\/api\/admin\/files\/(\d+)$/);
    if (request.method === "GET" && fileMatch) {
      await requireSession(request);
      return await serveFile(fileMatch[1]);
    }
    throw new HttpError(404, "Not found.");
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    return json(
      { error: status === 500 ? "The server could not complete the request." : error.message },
      status,
    );
  }
}
