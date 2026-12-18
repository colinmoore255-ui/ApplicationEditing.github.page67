const secureHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://api.openai.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
};

const json = (value, status = 200) =>
  Response.json(value, {
    status,
    headers: { ...secureHeaders, "Cache-Control": "no-store" },
  });

export default async function handler(request) {
  const url = new URL(request.url);
  const pathname = url.pathname === "/api"
    ? `/api/${url.searchParams.get("path") || ""}`
    : url.pathname;

  if (request.method !== "POST" || pathname !== "/api/ai/submission") {
    return json({ error: "Not found." }, 404);
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return json({ error: "OPENAI_API_KEY is not configured." }, 503);

  try {
    const payload = await request.json();
    const submission = payload.submission;
    if (!submission || typeof submission !== "object") {
      return json({ error: "A valid application is required." }, 400);
    }

    const prompt = [
      "Review this editor application and remember it for later admin questions.",
      "Return a concise plain-text summary of the applicant's role, software, experience, and work samples.",
      "Do not invent any facts.",
      JSON.stringify(submission),
    ].join("\n");

    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4.1-mini",
        input: prompt,
        ...(payload.previousResponseId ? { previous_response_id: payload.previousResponseId } : {}),
      }),
    });

    const result = await response.json();
    if (!response.ok) {
      return json(
        { error: result.error?.message || "AI could not process the application." },
        response.status,
      );
    }

    return json({
      summary: result.output_text || "No summary was returned.",
      responseId: result.id,
    });
  } catch (error) {
    console.error(error);
    return json({ error: "The AI service could not process the application." }, 500);
  }
}
