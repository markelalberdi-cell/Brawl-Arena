const { Room } = require("colyseus");
const { Schema, MapSchema, defineTypes } = require("@colyseus/schema");
const { randomBytes } = require("crypto");

const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const VALID_MODES = new Set(["gems", "survival", "heist"]);
const VALID_GAME_TYPES = new Set(["coop", "pvp"]);
const VALID_PVP_FORMATS = new Set(["ffa", "duel", "teams"]);
const privateRoomCodes = new Map();

function makeRoomCode() {
  let code = "";
  do {
    const bytes = randomBytes(6);
    code = Array.from(bytes, (byte) => ROOM_CODE_CHARS[byte % ROOM_CODE_CHARS.length]).join("");
  } while (privateRoomCodes.has(code));
  return code;
}

function safeNumber(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

function safeName(value) {
  if (typeof value !== "string") return "Jugador";
  const name = value.replace(/[<>]/g, "").trim().slice(0, 16);
  return name || "Jugador";
}

class PlayerState extends Schema {
  constructor() {
    super();
    this.name = "Jugador";
    this.x = 300;
    this.y = 240;
    this.angle = 0;
    this.hero = 0;
    this.ready = false;
    this.team = 0;
  }
}
defineTypes(PlayerState, {
  name: "string",
  x: "number",
  y: "number",
  angle: "number",
  hero: "number",
  ready: "boolean",
  team: "number"
});

class BrawlRoomState extends Schema {
  constructor() {
    super();
    this.players = new MapSchema();
    this.mode = "gems";
    this.status = "waiting";
    this.roomCode = "";
    this.gameType = "coop";
    this.format = "coop";
  }
}
defineTypes(BrawlRoomState, {
  players: { map: PlayerState },
  mode: "string",
  status: "string",
  roomCode: "string",
  gameType: "string",
  format: "string"
});

class BrawlRoom extends Room {
  constructor() {
    super();
    this.state = new BrawlRoomState();
    this.hostSessionId = null;
    this.privateCode = null;
    this.lastShotAt = new Map();
  }

  onCreate(options = {}) {
    this.maxClients = 4;
    this.autoDispose = true;
    this.setPatchRate(50);

    const requestedMode = String(options.mode || "gems");
    this.state.mode = VALID_MODES.has(requestedMode) ? requestedMode : "gems";
    const requestedType = String(options.gameType || "coop");
    this.state.gameType = VALID_GAME_TYPES.has(requestedType) ? requestedType : "coop";
    const requestedFormat = String(options.format || "coop");
    this.state.format = this.state.gameType === "coop" ? "coop" : (VALID_PVP_FORMATS.has(requestedFormat) ? requestedFormat : "ffa");
    this.maxClients = this.state.gameType === "pvp" && this.state.format === "duel" ? 2 : 4;

    const isPrivate = options.private === true;
    if (isPrivate) {
      this.setPrivate(true);
      this.privateCode = makeRoomCode();
      privateRoomCodes.set(this.privateCode, this.roomId);
      this.state.roomCode = this.privateCode;
    }

    this.setMetadata({ mode: this.state.mode, gameType: this.state.gameType, format: this.state.format, private: isPrivate });

    this.onMessage("player:update", (client, payload = {}) => {
      const player = this.state.players.get(client.sessionId);
      if (!player || !payload || typeof payload !== "object") return;

      player.x = safeNumber(payload.x, player.x, 15, 585);
      player.y = safeNumber(payload.y, player.y, 15, 465);
      player.angle = safeNumber(payload.angle, player.angle, -Math.PI * 4, Math.PI * 4);
    });

    this.onMessage("player:ready", (client, payload = {}) => {
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      player.ready = payload.ready === true;
      this.broadcast("player:ready", {
        sessionId: client.sessionId,
        ready: player.ready
      });
    });

    // Evento sincronizado para que todos los clientes vean el disparo.
    // El servidor limita la frecuencia para evitar spam de mensajes.
    this.onMessage("player:shoot", (client, payload = {}) => {
      if (!this.state.players.has(client.sessionId)) return;
      const now = Date.now();
      const last = this.lastShotAt.get(client.sessionId) || 0;
      if (now - last < 140) return;
      this.lastShotAt.set(client.sessionId, now);
      const angle = safeNumber(payload.angle, 0, -Math.PI * 4, Math.PI * 4);
      this.broadcast("player:shoot", {
        sessionId: client.sessionId,
        angle
      });
    });

    this.onMessage("match:start", (client) => {
      if (client.sessionId !== this.hostSessionId || this.state.status !== "waiting") return;
      this.state.status = "playing";
      this.broadcast("match:started", { mode: this.state.mode });
    });
  }

  onJoin(client, options = {}) {
    const player = new PlayerState();
    player.name = safeName(options.name);
    player.hero = Math.round(safeNumber(options.hero, 0, 0, 4));
    const playerIndex = this.clients.length - 1;
    player.team = this.state.gameType === "coop" ? 0 : (this.state.format === "teams" ? playerIndex % 2 : playerIndex);
    this.state.players.set(client.sessionId, player);

    if (!this.hostSessionId) this.hostSessionId = client.sessionId;

    client.send("room:welcome", {
      sessionId: client.sessionId,
      roomCode: this.privateCode,
      isHost: client.sessionId === this.hostSessionId,
      mode: this.state.mode,
      gameType: this.state.gameType,
      format: this.state.format,
      maxPlayers: this.maxClients
    });

    this.broadcast("player:joined", {
      sessionId: client.sessionId,
      name: player.name,
      hero: player.hero,
      team: player.team
    }, { except: client });
  }

  onLeave(client) {
    const player = this.state.players.get(client.sessionId);
    this.state.players.delete(client.sessionId);
    this.lastShotAt.delete(client.sessionId);
    this.broadcast("player:left", {
      sessionId: client.sessionId,
      name: player ? player.name : "Jugador"
    });

    if (client.sessionId === this.hostSessionId) {
      const nextHost = this.clients[0];
      this.hostSessionId = nextHost ? nextHost.sessionId : null;
      if (nextHost) nextHost.send("room:host", { isHost: true });
    }
  }

  onDispose() {
    if (this.privateCode && privateRoomCodes.get(this.privateCode) === this.roomId) {
      privateRoomCodes.delete(this.privateCode);
    }
    this.lastShotAt.clear();
  }

  static findPrivateRoom(code) {
    return privateRoomCodes.get(String(code || "").toUpperCase()) || null;
  }
}

module.exports = { BrawlRoom };
