# Editor application

This app is a static application form with an AI summary service. Submissions and AI conversation state are kept in the browser; the server does not store applications or uploaded files.

## Run locally

1. Copy `.env.example` to `.env`.
2. Set `OPENAI_API_KEY` to an OpenAI API key.
3. Run `npm install` and `npm start`.
4. Open `http://localhost:8000`.

Uploaded file contents are not sent to the AI or server. The admin panel reads submissions saved in local browser storage.

## Deploy

Set `OPENAI_API_KEY` in the hosting provider's environment. The `/api/ai/submission` route proxies requests to OpenAI and never receives uploaded file contents.
