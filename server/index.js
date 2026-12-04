import "dotenv/config";

import { createChatServer } from "./chatServer.js";

const PORT = Number(process.env.PORT) || 5000;
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || "http://localhost:5173";

// Overridable through the environment only so integration tests can use
// generous values; without them (or with a value that is not a positive
// number) the real limits apply.
const limits = {};
const messageRateLimit = Number(process.env.MESSAGE_RATE_LIMIT);
const maxConnectionsPerUser = Number(process.env.MAX_CONNECTIONS_PER_USER);
if (messageRateLimit > 0) limits.messageRateLimit = messageRateLimit;
if (maxConnectionsPerUser > 0) limits.maxConnectionsPerUser = maxConnectionsPerUser;

const { server } = createChatServer({ clientOrigin: CLIENT_ORIGIN, limits });

server.listen(PORT, () => {
  console.log(`listening on *:${PORT}`);
});
