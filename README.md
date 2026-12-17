# Editor application

## Deploy on Vercel

This project is a static frontend plus Vercel Node.js Functions under `api/`. It uses Neon Postgres for durable application records, Vercel Blob (private access) for uploaded work samples, and an HTTP-only admin session cookie.

### One-time setup

1. Connect a Neon Postgres database to this Vercel project through the Vercel Marketplace. Ensure `DATABASE_URL` is available in Production and Preview.
2. Create a **private** Vercel Blob store and connect it to this project. Keep the generated Blob credentials private.
3. Add `ADMIN_PASSWORD` in Vercel Environment Variables. Use a unique password with at least 16 characters. Never commit it to GitHub.
4. Redeploy after the storage integrations and environment variables are connected.

The API creates its required Postgres tables automatically on first use. Existing SQLite data in a local `data/` folder is not migrated automatically; export/import it separately if it contains applications that must be retained.

### API and security

- `POST /api/submissions`: accepts 1–10 image/video files, up to 50 MB total.
- `POST /api/admin/login`: verifies the admin password and creates a server-side session.
- `GET /api/admin/submissions`: returns submissions only to a signed-in admin.
- `GET /api/admin/files/:id`: streams a private Blob file only to a signed-in admin.
- `POST /api/admin/logout`: revokes the current session.
- `GET /api/health`: reports whether required services are configured (never returns secrets).

Submissions and sessions are stored in Postgres. Uploaded files are stored in a private Blob store; they are not public URLs. The API enforces file-type and size limits, validates form fields, and rate-limits repeated failed admin logins.

## Local legacy server

The original `server.js` remains available for local SQLite testing with Node.js 22.5 or later. Copy `.env.example` to `.env`, set a strong `ADMIN_PASSWORD`, and run `npm start`. This local SQLite mode is separate from the Vercel Postgres/Blob deployment.
