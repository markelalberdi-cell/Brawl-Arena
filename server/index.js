const http = require("http");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const colyseus = require("colyseus");
const { BrawlRoom } = require("./BrawlRoom");

const app = express();
const port = Number(process.env.PORT) || 2567;
const configuredOrigins = process.env.CLIENT_ORIGIN
  ? process.env.CLIENT_ORIGIN.split(",").map((origin) => origin.trim()).filter(Boolean)
  : "*";

app.use(cors({ origin: configuredOrigins }));
app.use(express.json({ limit: "64kb" }));

const accountRequests = new Map();
function accountRateLimit(request, response, next) {
  const now = Date.now();
  const key = request.ip || request.socket.remoteAddress || "unknown";
  const recent = (accountRequests.get(key) || []).filter((time) => now - time < 60000);
  if (recent.length >= 30) return response.status(429).json({ error: "Demasiadas solicitudes. Espera un minuto." });
  recent.push(now);
  accountRequests.set(key, recent);
  next();
}
app.use("/api/accounts", accountRateLimit);

function getSupabaseConfig() {
  const url = String(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!url || !serviceKey) throw new Error("El sistema de cuentas aún no está configurado en el servidor.");
  return { url, serviceKey };
}
async function supabaseRequest(path, options = {}) {
  const { url, serviceKey } = getSupabaseConfig();
  const response = await fetch(url + "/rest/v1/" + path, {
    ...options,
    headers: {
      apikey: serviceKey,
      Authorization: "Bearer " + serviceKey,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const body = await response.text();
  if (!response.ok) {
    console.error("Supabase account request failed:", response.status, body.slice(0, 300));
    throw new Error("No se pudo acceder al almacenamiento de cuentas.");
  }
  return body ? JSON.parse(body) : null;
}
function cleanAccountSnapshot(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Datos de cuenta no válidos.");
  const clean = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/^ba_[a-zA-Z0-9_]{1,80}$/.test(key) || key === "ba_accountCode") continue;
    if (typeof item !== "string" || item.length > 20000) throw new Error("Los datos de la cuenta no son válidos.");
    clean[key] = item;
  }
  if (Buffer.byteLength(JSON.stringify(clean), "utf8") > 50000) throw new Error("La partida ocupa demasiado espacio.");
  return clean;
}
function normalizeAccountCode(value) {
  return String(value || "").toUpperCase().replace(/[\s-]/g, "");
}

app.get("/", (_request, response) => {
  response.json({
    name: "Brawl Arena Multiplayer",
    status: "online",
    roomType: "brawl_arena",
    maxPlayersPerRoom: 4
  });
});

app.get("/health", (_request, response) => {
  response.status(200).json({ ok: true });
});

app.post("/api/accounts/create", async (request, response) => {
  try {
    const gameData = cleanAccountSnapshot(request.body && request.body.gameData);
    for (let attempt = 0; attempt < 4; attempt++) {
      const accountCode = crypto.randomBytes(16).toString("hex").toUpperCase();
      try {
        await supabaseRequest("player_accounts", {
          method: "POST",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ account_code: accountCode, game_data: gameData })
        });
        return response.status(201).json({ accountCode });
      } catch (error) {
        if (attempt === 3) throw error;
      }
    }
    return response.status(500).json({ error: "No se pudo crear la cuenta. Inténtalo de nuevo." });
  } catch (error) {
    return response.status(400).json({ error: error.message || "No se pudo crear la cuenta." });
  }
});

app.get("/api/accounts/:code", async (request, response) => {
  try {
    const accountCode = normalizeAccountCode(request.params.code);
    if (!/^[A-F0-9]{32}$/.test(accountCode)) return response.status(400).json({ error: "Código de cuenta no válido." });
    const rows = await supabaseRequest("player_accounts?select=game_data&account_code=eq." + encodeURIComponent(accountCode) + "&limit=1");
    if (!rows || !rows.length) return response.status(404).json({ error: "No se encontró la cuenta." });
    return response.json({ gameData: rows[0].game_data, serverNow: new Date().toISOString() });
  } catch (error) {
    return response.status(500).json({ error: error.message || "No se pudo recuperar el progreso." });
  }
});

app.post("/api/accounts/restore", async (request, response) => {
  try {
    const accountCode = normalizeAccountCode(request.body && request.body.accountCode);
    if (!/^[A-F0-9]{32}$/.test(accountCode)) return response.status(400).json({ error: "El código debe tener 32 caracteres." });
    const rows = await supabaseRequest("player_accounts?select=game_data&account_code=eq." + encodeURIComponent(accountCode) + "&limit=1");
    if (!rows || !rows.length) return response.status(404).json({ error: "No se encontró ninguna cuenta con ese código." });
    return response.json({ gameData: rows[0].game_data });
  } catch (error) {
    return response.status(500).json({ error: error.message || "No se pudo recuperar la cuenta." });
  }
});

app.put("/api/accounts/:code", async (request, response) => {
  try {
    const accountCode = normalizeAccountCode(request.params.code);
    if (!/^[A-F0-9]{32}$/.test(accountCode)) return response.status(400).json({ error: "Código de cuenta no válido." });
    const gameData = cleanAccountSnapshot(request.body && request.body.gameData);
    const existing = await supabaseRequest("player_accounts?select=game_data&account_code=eq." + encodeURIComponent(accountCode) + "&limit=1");
    if (!existing || !existing.length) return response.status(404).json({ error: "No se encontró la cuenta." });
    if (existing[0].game_data && existing[0].game_data._leaderboard) gameData._leaderboard = existing[0].game_data._leaderboard;
    const rows = await supabaseRequest("player_accounts?account_code=eq." + encodeURIComponent(accountCode), {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ game_data: gameData, updated_at: new Date().toISOString() })
    });
    if (!rows || !rows.length) return response.status(404).json({ error: "No se encontró la cuenta." });
    return response.json({ saved: true });
  } catch (error) {
    return response.status(400).json({ error: error.message || "No se pudo guardar la cuenta." });
  }
});


// Leaderboard API routes — deployed revision marker
app.post("/api/leaderboard/publish", async (request, response) => {
  try {
    const accountCode = normalizeAccountCode(request.body && request.body.accountCode);
    if (!/^[A-F0-9]{32}$/.test(accountCode)) return response.status(400).json({ error: "Código de cuenta no válido." });
    const name = String(request.body.playerName || "JUGADOR").replace(/[<>]/g, "").trim().slice(0, 20) || "JUGADOR";
    const trophies = Math.max(0, Math.min(1000000, Math.floor(Number(request.body.trophies) || 0)));
    const wins = Math.max(0, Math.min(1000000, Math.floor(Number(request.body.wins) || 0)));
    const existing = await supabaseRequest("player_accounts?select=game_data&account_code=eq." + encodeURIComponent(accountCode) + "&limit=1");
    if (!existing || !existing.length) return response.status(404).json({ error: "No se encontró la cuenta." });
    const gameData = existing[0].game_data || {};
    gameData._leaderboard = { name, trophies, wins };
    const rows = await supabaseRequest("player_accounts?account_code=eq." + encodeURIComponent(accountCode), {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ game_data: gameData, updated_at: new Date().toISOString() })
    });
    if (!rows || !rows.length) return response.status(404).json({ error: "No se encontró la cuenta." });
    return response.json({ published: true });
  } catch (error) {
    return response.status(500).json({ error: error.message || "No se pudo publicar la clasificación." });
  }
});

app.get("/api/leaderboard", async (_request, response) => {
  try {
    const rows = await supabaseRequest("player_accounts?select=game_data&limit=1000");
    const players = (rows || []).map((row) => row.game_data && row.game_data._leaderboard).filter((p) => p && typeof p.name === "string")
      .map((p) => ({ name: p.name.slice(0, 20), trophies: Math.max(0, Number(p.trophies) || 0), wins: Math.max(0, Number(p.wins) || 0) }))
      .sort((a, b) => b.trophies - a.trophies || b.wins - a.wins).slice(0, 100);
    return response.json({ players });
  } catch (error) {
    return response.status(500).json({ error: error.message || "No se pudo cargar la clasificación." });
  }
});

app.get("/api/rooms/:code", (request, response) => {
  const code = String(request.params.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (code.length !== 6) {
    return response.status(400).json({ error: "El código debe tener 6 caracteres." });
  }

  const roomId = BrawlRoom.findPrivateRoom(code);
  if (!roomId) {
    return response.status(404).json({ error: "No se encontró esa sala. Comprueba el código." });
  }

  return response.json({ roomId });
});

const server = http.createServer(app);
const gameServer = new colyseus.Server({ server });

gameServer.define("brawl_arena", BrawlRoom).filterBy(["mode", "gameType", "format"]);

server.listen(port, "0.0.0.0", () => {
  console.log(`Brawl Arena Multiplayer escuchando en el puerto ${port}`);
});

async function shutdown() {
  console.log("Cerrando el servidor de Brawl Arena...");
  try {
    await gameServer.gracefullyShutdown(false);
  } catch (error) {
    console.error("Error durante el cierre:", error);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
