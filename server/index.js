const http = require("http");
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
app.use(express.json({ limit: "10kb" }));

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
