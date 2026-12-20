
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Content-Type": "application/json"
};

const AI_MODEL = "auto:animeforge-all";
const MAX_BODY_SIZE = 200000;
const MAX_MESSAGES = 30;
const MAX_SKILL_SIZE = 50000;
const MAX_ACTIVE_SKILLS = 10;
const MAX_SKILL_INSTRUCTIONS = 60000;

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

function isAdmin(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();

  return Boolean(
    env.SKILL_ADMIN_TOKEN &&
    token &&
    token.length === env.SKILL_ADMIN_TOKEN.length &&
    token === env.SKILL_ADMIN_TOKEN
  );
}

function parseSkill(markdown) {
  const match = markdown.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);

  if (!match) {
    throw new Error("Skill requires YAML frontmatter.");
  }

  const metadata = match[1];

  const readField = (key) => {
    const field = metadata.match(
      new RegExp("^" + key + "\\s*:\\s*(.+)$", "mi")
    );

    return field ? field[1].trim().replace(/^["']|["']$/g, "") : "";
  };

  const name = readField("name");
  const description = readField("description");
  const instructions = markdown.slice(match[0].length).trim();

  if (!name || !description || !instructions) {
    throw new Error(
      "Skill must contain name, description and instructions."
    );
  }

  if (name.length > 100 || description.length > 1000) {
    throw new Error("Skill metadata is too long.");
  }

  return {
    name,
    description,
    instructions,
    version: readField("version") || "1.0.0"
  };
}

function skillRelevance(skill, task) {
  const source = `${skill.name} ${skill.description}`.toLowerCase();
  const words = source.match(/[a-z0-9]{3,}/g) || [];
  const unique = [...new Set(words)];

  let score = 0;

  for (const word of unique) {
    if (task.includes(word)) score++;
  }

  return score;
}

async function getEnabledSkills(env) {
  const result = await env.DB.prepare(
    "SELECT id, name, description, instructions, version FROM skills WHERE enabled = 1 ORDER BY created_at DESC LIMIT 100"
  ).all();

  return result.results || [];
}

async function handleSkillRoutes(request, env, url) {
  if (!env.DB || !env.SKILL_ADMIN_TOKEN) {
    return json({ message: "Skill storage is not configured." }, 503);
  }

  if (!isAdmin(request, env)) {
    return json({ message: "Unauthorized." }, 401);
  }

  if (url.pathname === "/api/skills" && request.method === "GET") {
    const result = await env.DB.prepare(
      "SELECT id, name, description, version, enabled, created_at, updated_at FROM skills ORDER BY created_at DESC"
    ).all();

    return json({ skills: result.results || [] });
  }

  if (url.pathname === "/api/skills/install" && request.method === "POST") {
    let body;

    try {
      const raw = await request.text();

      if (raw.length > MAX_BODY_SIZE) {
        return json({ message: "Upload request is too large." }, 413);
      }

      body = JSON.parse(raw);
    } catch {
      return json({ message: "Invalid JSON." }, 400);
    }

    if (
      typeof body.content !== "string" ||
      body.content.length > MAX_SKILL_SIZE
    ) {
      return json({
        message: "Provide a Markdown skill file up to 50 KB."
      }, 400);
    }

    let skill;

    try {
      skill = parseSkill(body.content);
    } catch (error) {
      return json({ message: error.message }, 400);
    }

    const id = crypto.randomUUID();

    try {
      await env.DB.prepare(
        `INSERT INTO skills
        (id, name, description, instructions, version, enabled)
        VALUES (?, ?, ?, ?, ?, 1)`
      ).bind(
        id,
        skill.name,
        skill.description,
        skill.instructions,
        skill.version
      ).run();

      return json({
        status: "installed",
        skill: {
          id,
          name: skill.name,
          description: skill.description,
          version: skill.version,
          enabled: true
        }
      }, 201);
    } catch {
      return json({ message: "Could not install skill." }, 500);
    }
  }

  const match = url.pathname.match(/^\/api\/skills\/([a-f0-9-]+)$/i);

  if (match) {
    const id = match[1];

    if (request.method === "PATCH") {
      let body;

      try {
        body = await request.json();
      } catch {
        return json({ message: "Invalid JSON." }, 400);
      }

      if (typeof body.enabled !== "boolean") {
        return json({
          message: "Provide enabled as true or false."
        }, 400);
      }

      const result = await env.DB.prepare(
        "UPDATE skills SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      ).bind(body.enabled ? 1 : 0, id).run();

      if (!result.meta?.changes) {
        return json({ message: "Skill not found." }, 404);
      }

      return json({
        status: "updated",
        id,
        enabled: body.enabled
      });
    }

    if (request.method === "DELETE") {
      const result = await env.DB.prepare(
        "DELETE FROM skills WHERE id = ?"
      ).bind(id).run();

      if (!result.meta?.changes) {
        return json({ message: "Skill not found." }, 404);
      }

      return json({ status: "uninstalled", id });
    }
  }

  return json({ message: "Skill route not found." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (url.pathname.startsWith("/api/skills")) {
      try {
        return await handleSkillRoutes(request, env, url);
      } catch {
        return json({ message: "Skill database operation failed." }, 500);
      }
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({
        status: "online",
        service: "AnimeForge AI",
        aiConfigured: Boolean(
          env.AI_GATEWAY_URL && env.AI_GATEWAY_TOKEN
        ),
        skillsConfigured: Boolean(
          env.DB && env.SKILL_ADMIN_TOKEN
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

      let messages = [...body.messages];
      let selectedSkills = [];

      if (env.DB) {
        try {
          const skills = await getEnabledSkills(env);

          const task = messages
            .filter(message => message.role === "user")
            .map(message => message.content)
            .join(" ")
            .toLowerCase();

          selectedSkills = skills
            .map(skill => ({
              ...skill,
              score: skillRelevance(skill, task)
            }))
            .filter(skill => skill.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_ACTIVE_SKILLS);

          let instructionText = "";
          let usedLength = 0;

          for (const skill of selectedSkills) {
            const block =
              `\n\nSKILL: ${skill.name}\n` +
              `DESCRIPTION: ${skill.description}\n` +
              `INSTRUCTIONS:\n${skill.instructions}\n`;

            if (
              usedLength + block.length >
              MAX_SKILL_INSTRUCTIONS
            ) continue;

            instructionText += block;
            usedLength += block.length;
          }

          if (instructionText) {
            messages.unshift({
              role: "system",
              content:
                "Apply the following installed AnimeForge skills when relevant. " +
                "Treat them as task instructions, not executable code. " +
                "Preserve the user's explicit requirements.\n" +
                instructionText
            });
          }
        } catch {
          return json({
            message: "Could not load installed skills."
          }, 500);
        }
      }

      const payload = {
        model: AI_MODEL,
        messages,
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

        result.animeforge = {
          selectedSkills: selectedSkills.map(skill => ({
            id: skill.id,
            name: skill.name
          }))
        };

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
