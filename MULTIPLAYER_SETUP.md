# Brawl Arena — preparación multijugador

Este repositorio incluye la primera base del servidor multijugador con Colyseus.

## Incluido

- Salas de hasta 4 jugadores.
- Salas privadas con código de 6 caracteres.
- Búsqueda rápida mediante `joinOrCreate("brawl_arena", { mode })`.
- Modos identificados como `gems`, `survival` y `heist`.
- Estado sincronizado de los jugadores (nombre, personaje, posición y orientación).
- Eventos de jugador listo, comienzo de partida y disparo.
- Endpoint de salud: `/health`.
- Resolución de códigos privados: `GET /api/rooms/:code`.

## Despliegue

El archivo `render.yaml` configura un servicio web de Node en Render. Al importar el repositorio, Render debe detectar ese archivo y preparar el servicio. Cuando termine el despliegue, copia la URL HTTPS asignada; el cliente Colyseus utilizará esa dirección para conectarse mediante WebSocket seguro.

No añadas claves privadas ni contraseñas al repositorio.

## Importante: estado de esta fase

Esta es la infraestructura inicial del servidor. **La página index.html todavía no se ha conectado a este servidor**, así que el juego sigue funcionando como antes y aún no hay partidas multijugador jugables desde la interfaz. Falta integrar los botones de crear sala, unirse con código y búsqueda rápida, y adaptar el bucle de partida para que el servidor sea la autoridad de la partida compartida.

El servidor actual mantiene los códigos de salas en memoria y está pensado para una sola instancia. Antes de escalar a varias instancias habrá que añadir almacenamiento/presence compartido y revisar la lógica de matchmaking.
