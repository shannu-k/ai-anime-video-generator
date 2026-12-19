
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json"
};

const AI_MODEL = "auto:animeforge-all";
const MAX_BODY_SIZE = 20000;
const MAX_MESSAGES = 30;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: cors
  });
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({
        status: "online",
        service: "AnimeForge AI",
        aiConfigured: Boolean(
          env.AI_GATEWAY_URL && env.AI_GATEWAY_TOKEN
        ),
        engine: "FreeLLM",
        model: AI_MODEL
      });
    }

    if (url.pathname === "/api/models" && request.method === "GET") {
      return json({
        status: env.AI_GATEWAY_URL && env.AI_GATEWAY_TOKEN
          ? "ready"
          : "not_configured",
        intelligence: {
          provider: "FreeLLM",
          model: AI_MODEL
        },
        videoGeneration: {
          provider: "Manual Veo.app workflow",
          apiIntegration: false
        }
      });
    }

    if (url.pathname === "/api/ai/chat" && request.method === "POST") {
      if (!env.AI_GATEWAY_URL || !env.AI_GATEWAY_TOKEN) {
        return json({
          message: "AI gateway is not configured."
        }, 503);
      }

      let body;

      try {
        const raw = await request.text();

        if (raw.length > MAX_BODY_SIZE) {
          return json({ message: "Request is too large." }, 413);
        }

        body = JSON.parse(raw);
      } catch {
        return json({ message: "Invalid JSON request." }, 400);
      }

      if (
        !Array.isArray(body.messages) ||
        body.messages.length === 0 ||
        body.messages.length > MAX_MESSAGES
      ) {
        return json({
          message: "Provide between 1 and 30 messages."
        }, 400);
      }

      const validMessages = body.messages.every(message =>
        message &&
        ["system", "user", "assistant"].includes(message.role) &&
        typeof message.content === "string" &&
        message.content.length <= 12000
      );

      if (!validMessages) {
        return json({
          message: "Invalid message format or message too long."
        }, 400);
      }

      const payload = {
        model: AI_MODEL,
        messages: body.messages,
        temperature: clampNumber(body.temperature, 0.7, 0, 1.5),
        max_tokens: Math.floor(
          clampNumber(body.max_tokens, 1500, 1, 4000)
        )
      };

      try {
        const gatewayUrl =
          env.AI_GATEWAY_URL.replace(/\/+$/, "") +
          "/v1/chat/completions";

        const response = await fetch(gatewayUrl, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${env.AI_GATEWAY_TOKEN}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(180000)
        });

        const result = await response.json();

        return json(result, response.status);
      } catch {
        return json({
          message: "AI gateway connection failed. Check that the local gateway and tunnel are running."
        }, 502);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
