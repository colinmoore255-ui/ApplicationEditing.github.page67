# Editor application

## Run locally

1. Copy `.env.example` to `.env`.
2. Set `ADMIN_PASSWORD` to a unique, random password of at least 16 characters. Do not commit `.env`.
3. Run `npm install` and then `npm start` with Node.js 22.5 or later.
4. Open `http://localhost:8000` and use **Admin** to sign in.

The four-digit code `5439` is not used for admin access: it is too short to protect real submissions. Admin authentication is handled on the server, with failed-login throttling and an HTTP-only session cookie.

## Stored data and limits

Submissions are saved in `data/submissions.sqlite`; uploaded files are stored under `data/uploads/` and are only downloadable through the authenticated admin panel. Each submission accepts up to 10 image/video files, with a combined request limit of 50 MB. Back up the entire `data/` directory to preserve submissions and uploads.

For self-hosted deployment, set `ADMIN_PASSWORD` in the hosting provider's secret/environment settings, serve the site over HTTPS, and attach persistent storage for `data/`. Do not expose the database or uploads directory as static web files.

## Deploy to Vercel

1. Create a Neon Postgres database and a **private** Vercel Blob store, then connect the Blob store to your Vercel project.
2. Add `DATABASE_URL` (the Neon connection string) and `ADMIN_PASSWORD` (at least 16 characters) to the Vercel project's environment variables.
3. Add `BLOB_READ_WRITE_TOKEN` to the project from the Blob store connection settings. The upload-token endpoint requires this read/write token.
4. Import this repository into Vercel and deploy. `vercel.json` builds the frontend for direct private Blob uploads and Vercel serves the API functions under `/api/`.

The Postgres tables are created automatically on the first API request. Vercel's function request-size limit is avoided by uploading files directly from the browser to Blob; each application is still limited to 10 files and 50 MB combined. Admin downloads are authenticated and streamed from private Blob storage.

GitHub Pages can host only the static page and cannot run this application's API. Deploy the project to Vercel (or another Node.js host with persistent database and file storage) to accept applications and use the admin panel.
