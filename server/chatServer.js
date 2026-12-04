import http from "http";
import { Server } from "socket.io";

import { createApp } from "./app.js";
import { createStore } from "./store.js";
import { registerSocketHandlers } from "./sockets.js";

// Wires the pieces together: store, Express app, HTTP server, Socket.io.
// Nothing listens yet: the caller decides the port (index.js uses PORT, tests
// use a random one) by calling `server.listen`.
export function createChatServer({
  clientOrigin,
  store = createStore(),
  limits,
  authLimit,
  uploadLimit,
} = {}) {
  const app = createApp({ store, clientOrigin, authLimit, uploadLimit });
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: {
      origin: clientOrigin,
      methods: ["GET", "POST"],
    },
  });
  const sockets = registerSocketHandlers(io, { store, limits });

  return {
    app,
    server,
    io,
    store,
    // Disconnects every client and stops listening (io.close also closes `server`).
    close() {
      sockets.dispose();
      return new Promise((resolve) => io.close(() => resolve()));
    },
  };
}
