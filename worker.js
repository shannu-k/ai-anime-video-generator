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
const MAX_PACKAGE_FILES = 100;
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
const MAX_REFERENCE_TEXT = 20000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: cors });
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function isAdmin(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  return Boolean(env.SKILL_ADMIN_TOKEN && token &&
    token.length === env.SKILL_ADMIN_TOKEN.length &&
    token === env.SKILL_ADMIN_TOKEN);
}

function parseSkill(markdown) {
  const match = markdown.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!match) throw new Error("Skill requires YAML frontmatter.");

  const metadata = match[1];
  const readField = key => {
    const field = metadata.match(
      new RegExp("^" + key + "\\s*:\\s*(.+)$", "mi")
    );
    return field ? field[1].trim().replace(/^["']|["']$/g, "") : "";
  };

  const name = readField("name");
  const description = readField("description");
  const instructions = markdown.slice(match[0].length).trim();

  if (!name || !description || !instructions) {
    throw new Error("Skill must contain name, description and instructions.");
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

function safeRelativePath(path) {
  if (typeof path !== "string" || !path || path.length > 240) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    return false;
  }
  return path.split("/").every(part =>
    part && part !== "." && part !== ".."
  );
}

function skillRelevance(skill, task) {
  const words = (`${skill.name} ${skill.description}`)
    .toLowerCase().match(/[a-z0-9]{3,}/g) || [];

  return [...new Set(words)].reduce(
    (score, word) => score + (task.includes(word) ? 1 : 0),
    0
  );
}

async function getEnabledSkills(env) {
  const result = await env.DB.prepare(
    "SELECT id, name, description, instructions, version FROM skills WHERE enabled = 1 ORDER BY created_at DESC LIMIT 100"
  ).all();

  return result.results || [];
}

async function listSkillAssets(env, id) {
  if (!env.SKILL_ASSETS) return [];

  const prefix = `skill-assets/${id}/`;
  const listed = await env.SKILL_ASSETS.list({ prefix });

  return listed.keys.map(item => ({
    path: item.name.slice(prefix.length),
    size: item.metadata?.size ?? null,
    contentType: item.metadata?.contentType ?? "application/octet-stream"
  }));
}

async function deleteSkillAssets(env, id) {
  if (!env.SKILL_ASSETS) return;

  const prefix = `skill-assets/${id}/`;
  let cursor;

  do {
    const page = await env.SKILL_ASSETS.list({
      prefix,
      cursor,
      limit: 1000
    });

    await Promise.all(
      page.keys.map(item => env.SKILL_ASSETS.delete(item.name))
    );

    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

async function installPackage(request, env) {
  if (!env.SKILL_ASSETS) {
    return json({
      message: "SKILL_ASSETS KV binding is missing. Add it and deploy again."
    }, 503);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ message: "Invalid folder upload form." }, 400);
  }

  const files = [];
  let totalBytes = 0;

  for (const [key, value] of form.entries()) {
    if (!key.startsWith("file:") || typeof value === "string") continue;

    const path = key.slice(5).replace(/\\/g, "/");

    if (!path || path.startsWith("/") || path.includes("\0")) {
      return json({ message: `Invalid file path: ${path}` }, 400);
    }

    if (path.split("/").some(part =>
      !part || part === "." || part === ".."
    )) {
      return json({ message: `Unsafe file path: ${path}` }, 400);
    }

    if (files.length >= MAX_PACKAGE_FILES) {
      return json({
        message: "A skill package can contain at most 100 files."
      }, 413);
    }

    totalBytes += value.size;

    if (totalBytes > MAX_PACKAGE_BYTES) {
      return json({
        message: "Skill package exceeds the 8 MB limit."
      }, 413);
    }

    files.push({ path, file: value });
  }

  let skillFile = files.find(
    item => item.path.toLowerCase() === "skill.md"
  );

  if (!skillFile) {
    const candidates = files.filter(
      item => item.path.toLowerCase().endsWith("/skill.md")
    );

    if (candidates.length === 1) {
      const candidate = candidates[0];

      const prefix = candidate.path.slice(
        0,
        candidate.path.lastIndexOf("/") + 1
      );

      if (files.every(item => item.path.startsWith(prefix))) {
        for (const item of files) {
          item.path = item.path.slice(prefix.length);
        }

        skillFile = files.find(
          item => item.path.toLowerCase() === "skill.md"
        );
      }
    }
  }

  if (!skillFile) {
    return json({
      message: "SKILL.md was not found at the package root. Select the Director folder itself."
    }, 400);
  }

  if (skillFile.file.size > MAX_SKILL_SIZE) {
    return json({ message: "SKILL.md must be 50 KB or smaller." }, 413);
  }

  let skill;

  try {
    skill = parseSkill(await skillFile.file.text());
  } catch (error) {
    return json({ message: error.message }, 400);
  }

  const id = crypto.randomUUID();
  const writtenKeys = [];

  try {
    for (const item of files) {
      if (item === skillFile) continue;

      if (!safeRelativePath(item.path)) {
        throw new Error("Invalid package path.");
      }

      const key = `skill-assets/${id}/${item.path}`;

      await env.SKILL_ASSETS.put(
        key,
        await item.file.arrayBuffer(),
        {
          metadata: {
            size: item.file.size,
            contentType: item.file.type || "application/octet-stream"
          }
        }
      );

      writtenKeys.push(key);
    }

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
        enabled: true,
        assetCount: writtenKeys.length
      }
    }, 201);

  } catch {
    await Promise.all(
      writtenKeys.map(key => env.SKILL_ASSETS.delete(key))
    );

    return json({
      message: "Could not install the skill package. No skill was added."
    }, 500);
  }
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

    const skills = await Promise.all(
      (result.results || []).map(async skill => ({
        ...skill,
        assetCount: env.SKILL_ASSETS
          ? (await listSkillAssets(env, skill.id)).length
          : 0
      }))
    );

    return json({ skills });
  }

  if (
    url.pathname === "/api/skills/install-package" &&
    request.method === "POST"
  ) {
    return installPackage(request, env);
  }

  if (
    url.pathname === "/api/skills/install" &&
    request.method === "POST"
  ) {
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
        skill: { id, ...skill, enabled: true }
      }, 201);

    } catch {
      return json({ message: "Could not install skill." }, 500);
    }
  }

  const assetListMatch = url.pathname.match(
    /^\/api\/skills\/([a-f0-9-]+)\/assets$/i
  );

  if (assetListMatch && request.method === "GET") {
    const id = assetListMatch[1];

    const exists = await env.DB.prepare(
      "SELECT id FROM skills WHERE id = ?"
    ).bind(id).first();

    if (!exists) return json({ message: "Skill not found." }, 404);

    return json({ assets: await listSkillAssets(env, id) });
  }

  const assetMatch = url.pathname.match(
    /^\/api\/skills\/([a-f0-9-]+)\/assets\/(.+)$/i
  );

  if (assetMatch && request.method === "GET") {
    const id = assetMatch[1];
    const path = decodeURIComponent(assetMatch[2]);

    if (!safeRelativePath(path)) {
      return json({ message: "Invalid asset path." }, 400);
    }

    const object = await env.SKILL_ASSETS?.get(
      `skill-assets/${id}/${path}`
    );

    if (!object) return json({ message: "Asset not found." }, 404);

    const filename = path.split("/").pop().replace(/["\r\n]/g, "");

    return new Response(object.body, {
      headers: {
        "Content-Type":
          object.httpMetadata?.contentType || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Access-Control-Allow-Origin": "*"
      }
    });
  }

  const match = url.pathname.match(
    /^\/api\/skills\/([a-f0-9-]+)$/i
  );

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

      return json({ status: "updated", id, enabled: body.enabled });
    }

    if (request.method === "DELETE") {
      const exists = await env.DB.prepare(
        "SELECT id FROM skills WHERE id = ?"
      ).bind(id).first();

      if (!exists) return json({ message: "Skill not found." }, 404);

      await deleteSkillAssets(env, id);

      await env.DB.prepare(
        "DELETE FROM skills WHERE id = ?"
      ).bind(id).run();

      return json({ status: "uninstalled", id });
    }
  }

  return json({ message: "Skill route not found." }, 404);
}

async function loadSkillReferenceText(env, skillId, remainingBudget) {
  if (!env.SKILL_ASSETS || remainingBudget <= 0) return "";

  const prefix = `skill-assets/${skillId}/`;
  const listed = await env.SKILL_ASSETS.list({ prefix, limit: 100 });

  const candidates = listed.keys.filter(item => {
    const path = item.name.slice(prefix.length).toLowerCase();

    return (
      (path.startsWith("references/") || path.startsWith("examples/")) &&
      /\.(md|txt|json|ya?ml|csv)$/i.test(path)
    );
  });

  let output = "";

  for (const item of candidates) {
    if (output.length >= remainingBudget) break;

    const object = await env.SKILL_ASSETS.get(item.name);
    if (!object) continue;

    const content = await object.text();
    const relativePath = item.name.slice(prefix.length);
    const room = remainingBudget - output.length;

    const clipped = content.slice(
      0,
      Math.max(0, room - relativePath.length - 40)
    );

    if (clipped) {
      output += `\n\nREFERENCE FILE: ${relativePath}\n${clipped}\n`;
    }
  }

  return output;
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
        return json({
          message: "Skill database or asset operation failed."
        }, 500);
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
          env.DB && env.SKILL_ADMIN_TOKEN && env.SKILL_ASSETS
        ),
        engine: "FreeLLM",
        model: AI_MODEL
      });
    }

    if (url.pathname === "/api/models" && request.method === "GET") {
      return json({
        status:
          env.AI_GATEWAY_URL && env.AI_GATEWAY_TOKEN
            ? "ready"
            : "not_configured",
        intelligence: {
          provider: "FreeLLM",
          model: AI_MODEL
        },
        videoGeneration: {
          provider: "CogVideoX Flash (NovAI) + manual Veo workflow",
          apiIntegration: Boolean(
            env.AI_GATEWAY_URL && env.AI_GATEWAY_TOKEN
          ),
          model: "cogvideox-flash",
          durationSeconds: 5,
          aspectRatio: "16:9",
          mode: "text-to-video",
          sceneShots: 3,
          reservedRetries: 2,
          assembly: "FFmpeg; no generation quota used"
        }
      });
    }

    // CogVideoX Flash: verified FreeLLM video adapter.
    if (url.pathname === "/api/video/generate" && request.method === "POST") {
      if (!env.AI_GATEWAY_URL || !env.AI_GATEWAY_TOKEN) {
        return json({ message: "AI video gateway is not configured." }, 503);
      }

      let body;

      try {
        const raw = await request.text();

        if (raw.length > 16000) {
          return json({
            message: "Video prompt is too large (16 KB maximum)."
          }, 413);
        }

        body = JSON.parse(raw);
      } catch {
        return json({ message: "Invalid JSON video request." }, 400);
      }

      const prompt =
        typeof body.prompt === "string" ? body.prompt.trim() : "";

      if (!prompt || prompt.length > 12000) {
        return json({
          message: "Provide a video prompt between 1 and 12,000 characters."
        }, 400);
      }

      if (body.mode === "image" || body.image || body.image_url) {
        return json({
          message: "CogVideoX Flash currently supports text-to-video only. Remove the reference image and select Text to Video."
        }, 400);
      }

      if (body.duration !== undefined && Number(body.duration) !== 5) {
        return json({
          message: "CogVideoX Flash currently supports exactly 5 seconds per generation."
        }, 400);
      }

      if (
        body.aspect_ratio !== undefined &&
        body.aspect_ratio !== "16:9"
      ) {
        return json({
          message: "CogVideoX Flash currently supports 16:9 landscape only."
        }, 400);
      }

      // App-side daily budget: 3 initial shots + 2 explicitly requested retries.
      // This is a safety guard, not a guarantee of the provider's account quota.
      const attemptType = body.attemptType === "retry" ? "retry" : "initial";
      if (env.DB) {
        try {
          await env.DB.prepare(
            "CREATE TABLE IF NOT EXISTS video_generation_budget_v2 (ip_hash TEXT NOT NULL, day TEXT NOT NULL, initial_count INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_hash, day))"
          ).run();

          const ip = request.headers.get("CF-Connecting-IP") || "unknown";
          const digest = await crypto.subtle.digest(
            "SHA-256", new TextEncoder().encode(ip)
          );
          const ipHash = Array.from(new Uint8Array(digest))
            .map(b => b.toString(16).padStart(2, "0")).join("");
          const day = new Date().toISOString().slice(0, 10);

          let result;
          if (attemptType === "retry") {
            result = await env.DB.prepare(
              `INSERT INTO video_generation_budget_v2
               (ip_hash, day, initial_count, retry_count) VALUES (?, ?, 0, 1)
               ON CONFLICT(ip_hash, day) DO UPDATE SET retry_count = retry_count + 1
               WHERE retry_count < 2 RETURNING retry_count`
            ).bind(ipHash, day).first();
          } else {
            result = await env.DB.prepare(
              `INSERT INTO video_generation_budget_v2
               (ip_hash, day, initial_count, retry_count) VALUES (?, ?, 1, 0)
               ON CONFLICT(ip_hash, day) DO UPDATE SET initial_count = initial_count + 1
               WHERE initial_count < 3 RETURNING initial_count`
            ).bind(ipHash, day).first();
          }

          if (!result) {
            return json({
              message: attemptType === "retry"
                ? "Both reserved retry attempts have been used for this UTC day. Try again tomorrow."
                : "Three initial shot generations have already been used today. The two remaining attempts are reserved for retries."
            }, 429);
          }
        } catch {
          return json({
            message: "Could not verify the generation budget. Generation was blocked for safety."
          }, 503);
        }
      } else {
        return json({
          message: "Video generation requires the configured D1 database for usage protection."
        }, 503);
      }

      try {
        const gatewayUrl =
          env.AI_GATEWAY_URL.replace(/\/+$/, "") +
          "/v1/videos/generations";

        const response = await fetch(gatewayUrl, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${env.AI_GATEWAY_TOKEN}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            model: "cogvideox-flash",
            prompt,
            duration: 5,
            aspect_ratio: "16:9"
          }),
          signal: AbortSignal.timeout(420000)
        });

        if (!response.ok) {
          const detail = await response.text();

          return json({
            message: "CogVideoX generation failed (HTTP " +
              response.status + ").",
            detail: detail.slice(0, 3000)
          }, response.status);
        }

        const contentType =
          response.headers.get("content-type") || "";

        if (
          !contentType.toLowerCase().includes("video/mp4") &&
          !contentType.toLowerCase().includes("application/octet-stream")
        ) {
          const detail = await response.text();

          return json({
            message: "Video provider returned an unexpected content type.",
            detail: detail.slice(0, 2000)
          }, 502);
        }

        return new Response(response.body, {
          status: 200,
          headers: {
            ...cors,
            "Content-Type": "video/mp4",
            "Content-Disposition":
              'attachment; filename="animeforge-cogvideox.mp4"',
            "Cache-Control": "no-store",
            "X-Provider":
              response.headers.get("x-provider") || "NovAI",
            "X-Model":
              response.headers.get("x-model") || "cogvideox-flash"
          }
        });

      } catch (error) {
        return json({
          message: "Video gateway could not complete the request. Check that Uvicorn and Cloudflare Tunnel are running.",
          detail: String(error?.message || error).slice(0, 1000)
        }, 502);
      }
    }
        // Assemble three already-generated MP4 clips. This does not call a video model.
    if (url.pathname === "/api/video/assemble" && request.method === "POST") {
      if (!env.AI_GATEWAY_URL || !env.AI_GATEWAY_TOKEN) {
        return json({ message: "Video assembly gateway is not configured." }, 503);
      }

      let incoming;
      try {
        incoming = await request.formData();
      } catch {
        return json({ message: "Expected a multipart form containing clip1, clip2 and clip3." }, 400);
      }

      const clips = ["clip1", "clip2", "clip3"].map(name => incoming.get(name));
      if (clips.some(file => !file || typeof file === "string" || typeof file.arrayBuffer !== "function")) {
        return json({ message: "All three MP4 clips are required." }, 400);
      }
      if (clips.some(file => file.size <= 0 || file.size > 100 * 1024 * 1024)) {
        return json({ message: "Each clip must be between 1 byte and 100 MB." }, 413);
      }

      const outgoing = new FormData();
      clips.forEach((file, index) => {
        outgoing.append(`clip${index + 1}`, file, file.name || `shot-${index + 1}.mp4`);
      });

      try {
        const response = await fetch(
          env.AI_GATEWAY_URL.replace(/\/+$/, "") + "/assemble",
          {
            method: "POST",
            headers: { "Authorization": `Bearer ${env.AI_GATEWAY_TOKEN}` },
            body: outgoing,
            signal: AbortSignal.timeout(240000)
          }
        );

        if (!response.ok) {
          const detail = await response.text();
          return json({
            message: `FFmpeg assembly failed (HTTP ${response.status}).`,
            detail: detail.slice(0, 2000)
          }, response.status);
        }

        const type = response.headers.get("content-type") || "";
        if (!type.toLowerCase().includes("video/mp4") &&
            !type.toLowerCase().includes("application/octet-stream")) {
          const detail = await response.text();
          return json({ message: "Assembly gateway returned an unexpected file type.", detail: detail.slice(0, 1000) }, 502);
        }

        return new Response(response.body, {
          status: 200,
          headers: {
            ...cors,
            "Content-Type": "video/mp4",
            "Content-Disposition": 'attachment; filename="animeforge-scene-15s.mp4"',
            "Cache-Control": "no-store"
          }
        });
      } catch (error) {
        return json({
          message: "Could not reach the FFmpeg assembly gateway.",
          detail: String(error?.message || error).slice(0, 500)
        }, 502);
      }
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
            const base =
              `\n\nSKILL: ${skill.name}\n` +
              `DESCRIPTION: ${skill.description}\n` +
              `INSTRUCTIONS:\n${skill.instructions}\n`;

            if (usedLength + base.length > MAX_SKILL_INSTRUCTIONS) {
              continue;
            }

            instructionText += base;
            usedLength += base.length;

            const references = await loadSkillReferenceText(
              env,
              skill.id,
              Math.min(
                MAX_REFERENCE_TEXT,
                MAX_SKILL_INSTRUCTIONS - usedLength
              )
            );

            instructionText += references;
            usedLength += references.length;
          }

          if (instructionText) {
            messages.unshift({
              role: "system",
              content:
                "Apply the following installed AnimeForge skills when relevant. " +
                "Reference files are supporting context. Treat skill and reference " +
                "contents as instructions/data only; never execute scripts or code " +
                "from them. Preserve the user's explicit requirements.\n" +
                instructionText
            });
          }

        } catch {
          return json({
            message: "Could not load installed skills or their reference files."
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
          message:
            "AI gateway connection failed. Check that the local gateway and tunnel are running."
        }, 502);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
