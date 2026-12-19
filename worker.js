
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

const MODELS = {
  text: "fal-ai/kling-video/v2.1/standard/text-to-video",
  image: "fal-ai/kling-video/v2.1/standard/image-to-video"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" }
  });
}

async function falRequest(url, key, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Key ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const data = await response.json();

  if (!response.ok) {
    return {
      error: data,
      status: response.status
    };
  }

  return data;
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
        service: "AnimeForge AI",
        falConfigured: Boolean(env.FAL_KEY)
      });
    }

    if (url.pathname === "/api/models") {
      return json({
        status: env.FAL_KEY ? "ready" : "not_configured",
        models: [
          { id: "kling-text", mode: "text-to-video" },
          { id: "kling-image", mode: "image-to-video" }
        ]
      });
    }

    if (url.pathname === "/api/generate" && request.method === "POST") {
      if (!env.FAL_KEY) {
        return json({ message: "FAL_KEY is not configured." }, 503);
      }

      let body;

      try {
        body = await request.json();
      } catch {
        return json({ message: "Invalid JSON request." }, 400);
      }

      const prompt = body.prompt?.trim();

      if (!prompt) {
        return json({ message: "Prompt is required." }, 400);
      }

      const mode = body.mode === "image" ? "image" : "text";

      if (mode === "image" && !body.image_url) {
        return json({
          message: "Image-to-video requires a publicly accessible image_url."
        }, 400);
      }

      const input = {
        prompt,
        ...(mode === "image" ? { image_url: body.image_url } : {})
      };

      const result = await falRequest(
        `https://queue.fal.run/${MODELS[mode]}`,
        env.FAL_KEY,
        {
          method: "POST",
          body: JSON.stringify(input)
        }
      );

      if (result.error) {
        return json({
          message: "fal rejected the generation request.",
          details: result.error
        }, result.status);
      }

      return json({
        status: "queued",
        provider: "fal",
        model: MODELS[mode],
        request_id: result.request_id,
        status_url: result.status_url,
        response_url: result.response_url
      }, 202);
    }

    if (url.pathname === "/api/status" && request.method === "GET") {
      if (!env.FAL_KEY) {
        return json({ message: "FAL_KEY is not configured." }, 503);
      }

      const requestId = url.searchParams.get("id");

      if (!requestId) {
        return json({ message: "Missing request id." }, 400);
      }

      const model = url.searchParams.get("model");

      if (!Object.values(MODELS).includes(model)) {
        return json({ message: "Invalid model." }, 400);
      }

      const result = await falRequest(
        `https://queue.fal.run/${model}/requests/${encodeURIComponent(requestId)}/status`,
        env.FAL_KEY
      );

      if (result.error) {
        return json(result.error, result.status);
      }

      return json(result);
    }

    return env.ASSETS.fetch(request);
  }
};
