
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    if (url.pathname === "/api/health") {
      return json({
        status: "online",
        service: "AnimeForge AI"
      });
    }

    if (url.pathname === "/api/models") {
      return json({
        status: "ready",
        models: [],
        message: "AI providers not configured yet"
      });
    }

    if (url.pathname === "/api/generate" && request.method === "POST") {
      let body;

      try {
        body = await request.json();
      } catch {
        return json({ message: "Invalid JSON request" }, 400);
      }

      if (!body.prompt || !body.prompt.trim()) {
        return json({ message: "Episode prompt is required" }, 400);
      }

      return json({
        status: "queued",
        message: "Request received. Video generation provider is not connected yet.",
        episode: body.episode || "Untitled episode",
        duration: body.duration || "half",
        style: body.style || "Japanese Cinematic Anime"
      }, 202);
    }

    return json({ service: "AnimeForge AI", status: "running" });
  }
};
