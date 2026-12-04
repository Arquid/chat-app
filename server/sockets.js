import { v4 as uuidv4 } from "uuid";

import { verifyToken } from "./users.js";
import { toggleReaction } from "./reactions.js";
import { safeHandler } from "./safeHandler.js";
import { isValidMessage, isValidRoomName, MAX_TEXT_LENGTH } from "./validation.js";
import { createRateLimiter } from "./rateLimiter.js";

export const DEFAULT_LIMITS = {
  messageRateLimit: 5, // sending, editing, deleting and reacting, per user per 10 s
  roomsPerMinute: 3,
  maxConnectionsPerUser: 5,
  maxRooms: 50,
  maxRoomsPerUser: 5,
};

// Authentication and every Socket.io event of the chat. `io` is any
// socket.io Server, so a test can attach this to one on a random port.
// Returns { dispose } which stops the limiter clean-up timer.
export function registerSocketHandlers(io, { store, limits = {} }) {
  const { messageRateLimit, roomsPerMinute, maxConnectionsPerUser, maxRooms, maxRoomsPerUser } = {
    ...DEFAULT_LIMITS,
    ...limits,
  };

  // One budget per account, shared by every connection the user has open.
  const messageLimiter = createRateLimiter({ limit: messageRateLimit, windowMs: 10_000 });
  const roomLimiter = createRateLimiter({ limit: roomsPerMinute, windowMs: 60_000 });
  const sweepTimer = setInterval(() => {
    messageLimiter.sweep();
    roomLimiter.sweep();
  }, 60_000);
  sweepTimer.unref();

  function countConnections(username) {
    let count = 0;
    for (const connected of io.sockets.sockets.values()) {
      if (connected.data.username === username) count++;
    }
    return count;
  }

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error("Authentication required"));
    try {
      socket.data.username = verifyToken(token).username;
    } catch {
      return next(new Error("Invalid or expired token"));
    }

    // The new socket is not in io.sockets yet, so this counts only existing ones.
    if (countConnections(socket.data.username) >= maxConnectionsPerUser) {
      return next(new Error("Too many connections"));
    }
    next();
  });

  function getRoomUsers(room) {
    const socketIds = io.sockets.adapter.rooms.get(room);
    if (!socketIds) return [];

    const usernames = new Set();
    for (const id of socketIds) {
      const username = io.sockets.sockets.get(id)?.data?.username;
      if (username) usernames.add(username);
    }
    return Array.from(usernames);
  }

  function broadcastRoomUsers(room) {
    io.to(room).emit("roomUsers", { room, users: getRoomUsers(room) });
  }

  io.on("connection", (socket) => {
    const limiterKey = socket.data.username.toLowerCase();

    // Shared budget for sending, editing, deleting and reacting, per account.
    function checkRateLimit() {
      if (!messageLimiter.take(limiterKey)) {
        socket.emit("rateLimitExceeded", { message: "You're sending messages too fast" });
        return false;
      }
      return true;
    }

    // Every client-triggered event goes through safeHandler, so a malformed
    // payload is ignored instead of throwing and crashing the server. Handlers
    // that take an object payload ignore null/primitive payloads automatically;
    // handlers whose payload is a string or nothing opt out.
    const on = (event, handler, options) => socket.on(event, safeHandler(handler, options));
    const ANY_PAYLOAD = { expectObject: false };

    const { rooms } = store;
    const defaultRoom = rooms.includes("general") ? "general" : rooms[0];
    socket.data.currentRoom = defaultRoom;
    socket.join(defaultRoom);

    socket.emit("roomList", rooms);
    socket.emit("roomMessages", {
      room: defaultRoom,
      messages: store.messagesIn(defaultRoom),
    });
    broadcastRoomUsers(defaultRoom);

    on("createRoom", (roomName) => {
      if (!roomLimiter.take(limiterKey)) {
        socket.emit("roomError", { message: "You're creating rooms too fast" });
        return;
      }
      if (!isValidRoomName(roomName)) {
        socket.emit("roomError", { message: "Room names must be 2-30 characters (letters, numbers, _ or -)" });
        return;
      }
      if (rooms.some((r) => r.toLowerCase() === roomName.toLowerCase())) {
        socket.emit("roomError", { message: "Room already exists" });
        return;
      }
      if (rooms.length >= maxRooms) {
        socket.emit("roomError", { message: "Room limit reached" });
        return;
      }
      if (store.ownedRoomCount(socket.data.username) >= maxRoomsPerUser) {
        socket.emit("roomError", { message: `You can create at most ${maxRoomsPerUser} rooms` });
        return;
      }

      rooms.push(roomName);
      store.roomOwners.set(roomName, socket.data.username);
      store.saveRooms();
      io.emit("roomList", rooms);
    }, ANY_PAYLOAD);

    on("joinRoom", (roomName) => {
      if (!rooms.includes(roomName)) {
        socket.emit("roomError", { message: "No such room" });
        return;
      }

      socket.to(socket.data.currentRoom).emit("userStoppedTyping", { username: socket.data.username });

      const previousRoom = socket.data.currentRoom;
      socket.leave(previousRoom);
      socket.data.currentRoom = roomName;
      socket.join(roomName);

      socket.emit("roomMessages", {
        room: roomName,
        messages: store.messagesIn(roomName),
      });

      broadcastRoomUsers(previousRoom);
      broadcastRoomUsers(roomName);
    }, ANY_PAYLOAD);

    on("sendMessage", (message) => {
      if (!checkRateLimit()) return;
      if (!isValidMessage(message)) return;
      if (message.image && !store.claimUpload(message.image, socket.data.username)) return;

      const room = socket.data.currentRoom;

      const safeMessage = {
        id: uuidv4(),
        room,
        username: socket.data.username,
        text: message.text.trim().slice(0, MAX_TEXT_LENGTH),
        image: message.image || null,
        timestamp: new Date().toISOString(),
      };

      store.addMessage(safeMessage);

      io.to(room).emit("receiveMessage", safeMessage);
    }, ANY_PAYLOAD);

    on("editMessage", ({ id, text }) => {
      if (!checkRateLimit()) return;
      if (typeof id !== "string") return;

      const existing = store.findMessage(id);
      // Ownership is checked server-side from the authenticated socket, never
      // trusted from the client, so a user can only ever edit their own messages.
      if (!existing || existing.username !== socket.data.username) return;
      if (!isValidMessage({ text, image: existing.image })) return;

      existing.text = text.trim().slice(0, MAX_TEXT_LENGTH);
      existing.edited = true;
      store.saveMessages();

      io.to(existing.room).emit("messageEdited", existing);
    });

    on("deleteMessage", ({ id }) => {
      if (!checkRateLimit()) return;
      if (typeof id !== "string") return;

      const existing = store.findMessage(id);
      if (!existing || existing.username !== socket.data.username) return;

      store.removeMessage(id);

      if (existing.image) store.releaseImage(existing.image);

      io.to(existing.room).emit("messageDeleted", { id, room: existing.room });
    });

    on("toggleReaction", ({ id, emoji }) => {
      if (!checkRateLimit()) return;
      if (typeof id !== "string") return;
      if (typeof emoji !== "string" || emoji.length === 0 || emoji.length > 8) return;

      const existing = store.findMessage(id);
      if (!existing) return;

      existing.reactions = toggleReaction(existing.reactions, emoji, socket.data.username);
      store.saveMessages();

      io.to(existing.room).emit("reactionUpdated", { id: existing.id, reactions: existing.reactions });
    });

    on("disconnect", () => {
      socket.to(socket.data.currentRoom).emit("userStoppedTyping", { username: socket.data.username });
      broadcastRoomUsers(socket.data.currentRoom);
    }, ANY_PAYLOAD);

    on("typing", () => {
      socket.to(socket.data.currentRoom).emit("userTyping", { username: socket.data.username });
    }, ANY_PAYLOAD);

    on("stopTyping", () => {
      socket.to(socket.data.currentRoom).emit("userStoppedTyping", { username: socket.data.username });
    }, ANY_PAYLOAD);
  });

  return {
    dispose() {
      clearInterval(sweepTimer);
    },
  };
}
