# Editor application

## Deploy on Vercel

This project is a static frontend plus a Vercel Node.js Function under `api/`. It uses a **private Vercel Blob store** for both application records and uploaded work samples, so no separate database integration is required.

### One-time setup

1. Connect a **private** Vercel Blob store to this Vercel project. The project used for deployment should have `BLOB_STORE_ID` available automatically.
2. Add `ADMIN_PASSWORD` in Vercel Environment Variables. Use a unique password with at least 16 characters. Never commit it to GitHub.
3. Redeploy after setting the environment variable.

The API stores submission metadata, uploaded files, admin sessions, and login-attempt records in private Blob storage. Existing SQLite data in a local `data/` folder is not migrated automatically; export/import it separately if it contains applications that must be retained.

### API and security

- `POST /api/submissions`: accepts 1–10 image/video files, up to 4 MB total.
- `POST /api/admin/login`: verifies the admin password and creates a server-side session.
- `GET /api/admin/submissions`: returns submissions only to a signed-in admin.
- `GET /api/admin/files/:id`: streams a private Blob file only to a signed-in admin.
- `POST /api/admin/logout`: revokes the current session.
- `GET /api/health`: reports whether Blob storage and admin configuration are present (never returns secrets).

All uploaded files and submission records are private. The API enforces file-type and size limits, validates form fields, and rate-limits repeated failed admin logins. Admin sessions are stored server-side and expire after eight hours.

## Local legacy server

The original `server.js` remains available for local SQLite testing with Node.js 22.5 or later. Copy `.env.example` to `.env`, set a strong `ADMIN_PASSWORD`, and run `npm start`. This local SQLite mode is separate from the Vercel private Blob deployment.
