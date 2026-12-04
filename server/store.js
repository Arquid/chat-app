import fs from "fs";
import path from "path";

import { loadMessages, saveMessages } from "./messages.js";
import { loadRooms, saveRooms } from "./rooms.js";
import { loadUploads, saveUploads } from "./uploads.js";
import { loadRoomOwners, saveRoomOwners } from "./roomOwners.js";
import { parseImagePath } from "./validation.js";
import { UPLOADS_DIR } from "./paths.js";

export const MAX_HISTORY = 200;

// Everything the server remembers (rooms, who owns them, messages, the upload
// registry) together with the rules for changing it. Both the HTTP routes and
// the socket handlers share one store, and a test can build a fresh one.
export function createStore({ uploadsDir = UPLOADS_DIR } = {}) {
  const store = {
    rooms: loadRooms(),
    roomOwners: loadRoomOwners(),
    // Messages saved before image references were validated may hold arbitrary
    // strings in `image`; drop anything that is not one of our own upload paths.
    messages: loadMessages().map((m) => (m.image && !parseImagePath(m.image) ? { ...m, image: null } : m)),
    uploads: loadUploads(),

    saveRooms() {
      saveRooms(store.rooms);
      saveRoomOwners(store.roomOwners);
    },

    saveMessages() {
      saveMessages(store.messages);
    },

    // Remembers who uploaded a file, so only that user can attach it to a message.
    recordUpload(fileName, owner) {
      store.uploads[fileName] = { owner, createdAt: new Date().toISOString(), used: false };
      saveUploads(store.uploads);
    },

    // A message may only reference an image its own sender uploaded, and each
    // upload can be attached to one message only. Marks the upload as used.
    claimUpload(imagePath, username) {
      const fileName = parseImagePath(imagePath);
      const entry = fileName && Object.hasOwn(store.uploads, fileName) ? store.uploads[fileName] : null;
      if (!entry || entry.owner !== username || entry.used) return false;

      entry.used = true;
      saveUploads(store.uploads);
      return true;
    },

    // Deletes the file behind a removed message's image, unless some other
    // message still shows it. Only paths of our own upload format are touched.
    releaseImage(imagePath) {
      const fileName = parseImagePath(imagePath);
      if (!fileName) return;
      if (store.messages.some((m) => m.image === imagePath)) return;

      delete store.uploads[fileName];
      saveUploads(store.uploads);
      fs.unlink(path.join(uploadsDir, fileName), () => {});
    },

    // Keeps only the newest MAX_HISTORY messages of a room.
    trimRoomHistory(room) {
      const roomMessages = store.messages.filter((m) => m.room === room);
      if (roomMessages.length <= MAX_HISTORY) return;

      let overflow = roomMessages.length - MAX_HISTORY;
      store.messages = store.messages.filter((m) => {
        if (m.room === room && overflow > 0) {
          overflow--;
          return false;
        }
        return true;
      });
    },

    messagesIn(room) {
      return store.messages.filter((m) => m.room === room);
    },

    findMessage(id) {
      return store.messages.find((m) => m.id === id);
    },

    addMessage(message) {
      store.messages.push(message);
      store.trimRoomHistory(message.room);
      store.saveMessages();
    },

    removeMessage(id) {
      store.messages = store.messages.filter((m) => m.id !== id);
      store.saveMessages();
    },

    ownedRoomCount(username) {
      return [...store.roomOwners.values()].filter((owner) => owner === username).length;
    },
  };

  return store;
}
