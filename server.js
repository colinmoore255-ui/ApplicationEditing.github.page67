import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import aiHandler from "./backend.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDirectory = path.join(root, "dist");
const port = Number(process.env.PORT || 8000);

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);

    if (url.pathname === "/api/ai/submission" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const aiRequest = new Request(url, {
        method: request.method,
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      const aiResponse = await aiHandler(aiRequest);
      aiResponse.headers.forEach((value, name) => response.setHeader(name, value));
      response.writeHead(aiResponse.status);
      response.end(Buffer.from(await aiResponse.arrayBuffer()));
      return;
    }

    const assets = new Map([
      ["/", ["index.html", "text/html; charset=utf-8"]],
      ["/index.html", ["index.html", "text/html; charset=utf-8"]],
      ["/index.css", ["index.css", "text/css; charset=utf-8"]],
      ["/index.js", ["index.js", "text/javascript; charset=utf-8"]],
      ["/styles.css", ["index.css", "text/css; charset=utf-8"]],
      ["/app.js", ["index.js", "text/javascript; charset=utf-8"]],
    ]);
    const asset = assets.get(url.pathname);
    if (request.method === "GET" && asset) {
      const content = await readFile(path.join(publicDirectory, asset[0]));
      response.writeHead(200, { "Content-Type": asset[1], "Cache-Control": "no-cache" });
      response.end(content);
      return;
    }

    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found.");
  } catch (error) {
    console.error(error);
    response.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "The server could not complete the request." }));
  }
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Editor application listening on port ${port}.`);
});
