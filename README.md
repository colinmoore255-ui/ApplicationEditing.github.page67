# Editor application

## Run locally

1. Copy `.env.example` to `.env`.
2. Set `ADMIN_PASSWORD` to a unique, random password of at least 16 characters. Do not commit `.env`.
3. Run `npm start` with Node.js 22.5 or later.
4. Open `http://localhost:8000` and use **Admin** to sign in.

The four-digit code `5439` is not used for admin access: it is too short to protect real submissions. Admin authentication is handled on the server, with failed-login throttling and an HTTP-only session cookie.

## Stored data and limits

Submissions are saved in `data/submissions.sqlite`; uploaded files are stored under `data/uploads/` and are only downloadable through the authenticated admin panel. Each submission accepts up to 10 image/video files, with a combined request limit of 50 MB. Back up the entire `data/` directory to preserve submissions and uploads.

For deployment, set `ADMIN_PASSWORD` in the hosting provider's secret/environment settings, serve the site over HTTPS, and attach persistent storage for `data/`. Do not expose the database or uploads directory as static web files.

GitHub Pages can host only the static page and cannot run this application's Node.js API. To accept submissions or use the admin panel, deploy `server.js` to a Node.js host with persistent storage; the page's `/api/...` requests must be routed to that server. A GitHub Pages-only deployment will show a message explaining that the application server is unavailable.
