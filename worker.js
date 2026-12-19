
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    if (url.pathname === "/api/health") {
      return Response.json({
        status: "online",
        service: "AnimeForge AI",
        message: "Backend connected"
      }, { headers: cors });
    }

    if (url.pathname === "/api/models") {
      return Response.json({
        status: "ready",
        models: [],
        message: "Model providers will be connected next"
      }, { headers: cors });
    }

    return Response.json({
      service: "AnimeForge AI",
      status: "running"
    }, { headers: cors });
  }
};
