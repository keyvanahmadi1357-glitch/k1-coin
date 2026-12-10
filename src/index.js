
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" }
  });
}

async function verifyTelegram(initData, token) {
  if (!initData || !token) return null;

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return null;

  const authDate = Number(params.get("auth_date"));
  if (!authDate || Math.floor(Date.now() / 1000) - authDate > 86400) {
    return null;
  }

  params.delete("hash");

  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const encoder = new TextEncoder();

  const secretKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const secret = await crypto.subtle.sign(
    "HMAC",
    secretKey,
    encoder.encode(token)
  );

  const validationKey = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    validationKey,
    encoder.encode(checkString)
  );

  const calculatedHash = [...new Uint8Array(signature)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");

  if (calculatedHash !== receivedHash) return null;

  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

async function getPlayer(request, env) {
  const body = await request.json();
  const user = await verifyTelegram(body.initData, env.TELEGRAM_BOT_TOKEN);

  if (!user || !user.id) return null;

  const now = Math.floor(Date.now() / 1000);

  await env.DB.prepare(`
    INSERT INTO users
      (telegram_id, username, first_name, created_at, last_seen)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(telegram_id) DO UPDATE SET
      username = excluded.username,
      first_name = excluded.first_name,
      last_seen = excluded.last_seen
  `).bind(
    String(user.id),
    user.username || null,
    user.first_name || "Player",
    now,
    now
  ).run();

  await env.DB.prepare(`
    INSERT INTO user_presence (telegram_id, last_ping)
    VALUES (?, ?)
    ON CONFLICT(telegram_id) DO UPDATE SET last_ping = excluded.last_ping
  `).bind(String(user.id), now).run();

  return user;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/health") {
        return reply({
          success: true,
          project: "K1 COIN",
          status: "API is running"
        });
      }

      if (path === "/api/stats" && request.method === "GET") {
        const now = Math.floor(Date.now() / 1000);

        const total = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM users"
        ).first();

        const active = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM users WHERE last_seen >= ?"
        ).bind(now - 7 * 86400).first();

        const online = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM user_presence WHERE last_ping >= ?"
        ).bind(now - 60).first();

        return reply({
          success: true,
          total_members: total.count,
          active_members: active.count,
          online_now: online.count
        });
      }

      if (path === "/api/leaderboard" && request.method === "GET") {
        const result = await env.DB.prepare(`
          SELECT first_name, username, balance, total_taps
          FROM users
          ORDER BY balance DESC
          LIMIT 20
        `).all();

        return reply({ success: true, players: result.results });
      }

      if (request.method === "POST" && path === "/api/auth") {
        const user = await getPlayer(request, env);
        if (!user) return reply({ success: false, error: "Invalid Telegram session" }, 401);

        const player = await env.DB.prepare(`
          SELECT telegram_id, first_name, username, balance, energy, total_taps
          FROM users WHERE telegram_id = ?
        `).bind(String(user.id)).first();

        return reply({ success: true, player });
      }

      if (request.method === "POST" && path === "/api/ping") {
        const user = await getPlayer(request, env);
        if (!user) return reply({ success: false, error: "Invalid Telegram session" }, 401);

        return reply({ success: true, message: "Presence updated" });
      }

      if (request.method === "POST" && path === "/api/tap") {
        const user = await getPlayer(request, env);
        if (!user) return reply({ success: false, error: "Invalid Telegram session" }, 401);

        const now = Math.floor(Date.now() / 1000);

        const updated = await env.DB.prepare(`
          UPDATE users
          SET balance = balance + 1,
              energy = energy - 1,
              total_taps = total_taps + 1,
              last_seen = ?
          WHERE telegram_id = ? AND energy > 0
          RETURNING balance, energy, total_taps
        `).bind(now, String(user.id)).first();

        if (!updated) {
          return reply({ success: false, error: "No energy left" }, 400);
        }

        await env.DB.prepare(`
          INSERT INTO tap_events (telegram_id, created_at)
          VALUES (?, ?)
        `).bind(String(user.id), now).run();

        return reply({ success: true, player: updated });
      }

      return reply({ success: false, error: "Not found" }, 404);

    } catch (error) {
      return reply({
        success: false,
        error: "Server error"
      }, 500);
    }
  }
};
