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
    if (existing[0].game_data && existing[0].game_data._social) gameData._social = existing[0].game_data._social;
    if (existing[0].game_data && existing[0].game_data._club) gameData._club = existing[0].game_data._club;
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



function cleanSocial(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    friendCode: /^[A-F0-9]{8}$/.test(String(source.friendCode || "")) ? String(source.friendCode) : "",
    requests: Array.isArray(source.requests) ? source.requests.filter(x => x && /^[A-F0-9]{8}$/.test(String(x.friendCode || ""))).slice(0, 100) : [],
    friends: Array.isArray(source.friends) ? source.friends.filter(x => x && /^[A-F0-9]{8}$/.test(String(x.friendCode || ""))).slice(0, 200) : []
  };
}
async function findAccountByFriendCode(friendCode) {
  const rows = await supabaseRequest("player_accounts?select=account_code,game_data&limit=1000");
  return (rows || []).find(row => cleanSocial(row.game_data && row.game_data._social).friendCode === friendCode) || null;
}
async function updateSocialAccount(row, social) {
  const gameData = row.game_data && typeof row.game_data === "object" ? row.game_data : {};
  gameData._social = cleanSocial(social);
  const updated = await supabaseRequest("player_accounts?account_code=eq." + encodeURIComponent(row.account_code), {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ game_data: gameData, updated_at: new Date().toISOString() })
  });
  if (!updated || !updated.length) throw new Error("No se pudo guardar la lista de amigos.");
  return gameData._social;
}
app.post("/api/friends/profile", async (request, response) => {
  try {
    const accountCode = normalizeAccountCode(request.body && request.body.accountCode);
    if (!/^[A-F0-9]{32}$/.test(accountCode)) return response.status(400).json({ error: "Código de cuenta no válido." });
    const rows = await supabaseRequest("player_accounts?select=account_code,game_data&account_code=eq." + encodeURIComponent(accountCode) + "&limit=1");
    if (!rows || !rows.length) return response.status(404).json({ error: "No se encontró la cuenta." });
    const social = cleanSocial(rows[0].game_data && rows[0].game_data._social);
    if (!social.friendCode) social.friendCode = crypto.randomBytes(4).toString("hex").toUpperCase();
    const saved = await updateSocialAccount(rows[0], social);
    return response.json({ friendCode: saved.friendCode, requests: saved.requests, friends: saved.friends });
  } catch (error) {
    return response.status(500).json({ error: error.message || "No se pudo abrir Amigos." });
  }
});
app.post("/api/friends/request", async (request, response) => {
  try {
    const accountCode = normalizeAccountCode(request.body && request.body.accountCode);
    const friendCode = String(request.body && request.body.friendCode || "").toUpperCase().replace(/[^A-F0-9]/g, "");
    const playerName = String(request.body && request.body.playerName || "JUGADOR").replace(/[<>]/g, "").trim().slice(0, 20) || "JUGADOR";
    if (!/^[A-F0-9]{32}$/.test(accountCode) || !/^[A-F0-9]{8}$/.test(friendCode)) return response.status(400).json({ error: "Código de amigo no válido." });
    const ownRows = await supabaseRequest("player_accounts?select=account_code,game_data&account_code=eq." + encodeURIComponent(accountCode) + "&limit=1");
    if (!ownRows || !ownRows.length) return response.status(404).json({ error: "No se encontró tu cuenta." });
    const ownSocial = cleanSocial(ownRows[0].game_data && ownRows[0].game_data._social);
    if (!ownSocial.friendCode) ownSocial.friendCode = crypto.randomBytes(4).toString("hex").toUpperCase();
    if (ownSocial.friendCode === friendCode) return response.status(400).json({ error: "No puedes enviarte una solicitud a ti mismo." });
    if (ownSocial.friends.some(x => x.friendCode === friendCode)) return response.status(409).json({ error: "Ese jugador ya está en tu lista de amigos." });
    const target = await findAccountByFriendCode(friendCode);
    if (!target) return response.status(404).json({ error: "No se encontró ningún jugador con ese código." });
    const targetSocial = cleanSocial(target.game_data && target.game_data._social);
    if (targetSocial.friends.some(x => x.friendCode === ownSocial.friendCode)) return response.status(409).json({ error: "Ya sois amigos." });
    if (targetSocial.requests.some(x => x.friendCode === ownSocial.friendCode)) return response.status(409).json({ error: "Ya has enviado una solicitud a ese jugador." });
    targetSocial.requests.push({ friendCode: ownSocial.friendCode, name: playerName, createdAt: new Date().toISOString() });
    await updateSocialAccount(target, targetSocial);
    await updateSocialAccount(ownRows[0], ownSocial);
    return response.json({ sent: true });
  } catch (error) {
    return response.status(500).json({ error: error.message || "No se pudo enviar la solicitud." });
  }
});
app.post("/api/friends/respond", async (request, response) => {
  try {
    const accountCode = normalizeAccountCode(request.body && request.body.accountCode);
    const requesterCode = String(request.body && request.body.requesterCode || "").toUpperCase().replace(/[^A-F0-9]/g, "");
    const accept = request.body && request.body.accept === true;
    if (!/^[A-F0-9]{32}$/.test(accountCode) || !/^[A-F0-9]{8}$/.test(requesterCode)) return response.status(400).json({ error: "Solicitud no válida." });
    const ownRows = await supabaseRequest("player_accounts?select=account_code,game_data&account_code=eq." + encodeURIComponent(accountCode) + "&limit=1");
    if (!ownRows || !ownRows.length) return response.status(404).json({ error: "No se encontró tu cuenta." });
    const ownSocial = cleanSocial(ownRows[0].game_data && ownRows[0].game_data._social);
    const pending = ownSocial.requests.find(x => x.friendCode === requesterCode);
    if (!pending) return response.status(404).json({ error: "La solicitud ya no está disponible." });
    ownSocial.requests = ownSocial.requests.filter(x => x.friendCode !== requesterCode);
    if (accept) {
      const requester = await findAccountByFriendCode(requesterCode);
      if (!requester) return response.status(404).json({ error: "La cuenta del jugador ya no existe." });
      const requesterSocial = cleanSocial(requester.game_data && requester.game_data._social);
      if (!ownSocial.friends.some(x => x.friendCode === requesterCode)) ownSocial.friends.push({ friendCode: requesterCode, name: pending.name || "JUGADOR" });
      if (!requesterSocial.friends.some(x => x.friendCode === ownSocial.friendCode)) requesterSocial.friends.push({ friendCode: ownSocial.friendCode, name: String(request.body.playerName || "JUGADOR").replace(/[<>]/g, "").slice(0, 20) });
      await updateSocialAccount(requester, requesterSocial);
    }
    const saved = await updateSocialAccount(ownRows[0], ownSocial);
    return response.json({ accepted: accept, requests: saved.requests, friends: saved.friends });
  } catch (error) {
    return response.status(500).json({ error: error.message || "No se pudo responder a la solicitud." });
  }
});


function cleanClub(value) {
  const x = value && typeof value === "object" && !Array.isArray(value) ? value : null;
  if (!x || !/^[A-F0-9]{8}$/.test(String(x.code || ""))) return null;
  return { code: String(x.code), name: String(x.name || "CLUB").replace(/[<>]/g, "").trim().slice(0, 20) || "CLUB", owner: /^[A-F0-9]{32}$/.test(String(x.owner || "")) ? String(x.owner) : "" };
}
app.post("/api/clubs/action", async (request, response) => {
  try {
    const accountCode = normalizeAccountCode(request.body && request.body.accountCode);
    const action = String(request.body && request.body.action || "");
    if (!/^[A-F0-9]{32}$/.test(accountCode)) return response.status(400).json({ error: "Código de cuenta no válido." });
    const rows = await supabaseRequest("player_accounts?select=account_code,game_data&limit=1000");
    const own = (rows || []).find(row => row.account_code === accountCode);
    if (!own) return response.status(404).json({ error: "No se encontró tu cuenta." });
    const ownData = own.game_data && typeof own.game_data === "object" ? own.game_data : {};
    let club = cleanClub(ownData._club);
    const playerName = String(request.body && request.body.playerName || "JUGADOR").replace(/[<>]/g, "").trim().slice(0, 20) || "JUGADOR";
    if (action === "create") {
      const name = String(request.body && request.body.name || "").replace(/[<>]/g, "").trim().slice(0, 20);
      if (name.length < 3) return response.status(400).json({ error: "El nombre del club debe tener entre 3 y 20 caracteres." });
      if (club) return response.status(409).json({ error: "Ya perteneces a un club. Sal de él antes de crear otro." });
      const code = crypto.randomBytes(4).toString("hex").toUpperCase();
      club = { code, name, owner: accountCode };
    } else if (action === "join") {
      const code = String(request.body && request.body.code || "").toUpperCase().replace(/[^A-F0-9]/g, "");
      if (!/^[A-F0-9]{8}$/.test(code)) return response.status(400).json({ error: "Introduce un código de club de 8 caracteres." });
      if (club) return response.status(409).json({ error: "Ya perteneces a un club. Sal de él primero." });
      const leader = (rows || []).find(row => cleanClub(row.game_data && row.game_data._club)?.code === code);
      if (!leader) return response.status(404).json({ error: "No se encontró ese club." });
      club = cleanClub(leader.game_data._club);
    } else if (action === "leave") {
      if (!club) return response.status(400).json({ error: "No perteneces a ningún club." });
      if (club.owner === accountCode) {
        for (const member of rows || []) {
          const memberClub = cleanClub(member.game_data && member.game_data._club);
          if (memberClub && memberClub.code === club.code) {
            const memberData = member.game_data && typeof member.game_data === "object" ? member.game_data : {};
            delete memberData._club;
            await supabaseRequest("player_accounts?account_code=eq." + encodeURIComponent(member.account_code), {
              method: "PATCH", headers: { Prefer: "return=minimal" },
              body: JSON.stringify({ game_data: memberData, updated_at: new Date().toISOString() })
            });
          }
        }
      }
      club = null;
    } else if (action !== "profile") {
      return response.status(400).json({ error: "Acción de club no válida." });
    }
    if (action !== "profile") {
      if (club) ownData._club = club; else delete ownData._club;
      await supabaseRequest("player_accounts?account_code=eq." + encodeURIComponent(accountCode), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ game_data: ownData, updated_at: new Date().toISOString() })
      });
    }
    const current = action === "profile" ? cleanClub(ownData._club) : club;
    let members = [];
    if (current) members = (rows || []).filter(row => cleanClub(row.game_data && row.game_data._club)?.code === current.code)
      .map(row => ({ name: String(row.game_data && row.game_data.ba_playerName || (row.account_code === accountCode ? playerName : "JUGADOR")).replace(/[<>]/g, "").slice(0, 20), owner: row.account_code === current.owner }))
      .slice(0, 100);
    return response.json({ club: current, members });
  } catch (error) {
    return response.status(500).json({ error: error.message || "No se pudo completar la acción del club." });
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
