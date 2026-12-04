// @vitest-environment node
//
// Every Socket.io event of the chat, against the real handlers running inside
// the test process (so they are covered). Crash behaviour with a separate
// server process is in hardening.integration.test.js.
import fs from "node:fs";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { startInProcessServer, removeInProcessData } from "./helpers/chatServer.js";
import { connectClient, eventsOf, register, sleep, uploadImage, waitFor } from "./helpers/serverProcess.js";

vi.setConfig({ testTimeout: 30000, hookTimeout: 60000 });

const clients = [];
let server;

async function connectAs(name, { room } = {}) {
  const token = await register(server, name);
  const client = await connectClient(server, token);
  clients.push(client);
  client.token = token;
  if (room) {
    client.socket.emit("joinRoom", room);
    await waitFor(() => eventsOf(client, "roomMessages").find((e) => e.room === room));
  }
  return client;
}

const received = (client, text) => eventsOf(client, "receiveMessage").find((m) => m.text === text);
const roomUsersOf = (client, room) => eventsOf(client, "roomUsers").filter((e) => e.room === room).at(-1)?.users;
const message = (id, room, username, text, extra = {}) => ({
  id,
  room,
  username,
  text,
  image: null,
  timestamp: "2026-01-01T00:00:00.000Z",
  ...extra,
});

async function start(options) {
  server = await startInProcessServer(options);
}

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  if (server) await server.stop();
  server = null;
});

afterAll(() => removeInProcessData());

describe("who may connect", () => {
  it("refuses a connection without a token", async () => {
    await start();
    await expect(connectClient(server, undefined)).rejects.toThrow("Authentication required");
  });

  it.each([
    ["a garbage token", () => "garbage"],
    ["a token signed with another secret", () => jwt.sign({ username: "alice" }, "other-secret")],
    ["an expired token", () => jwt.sign({ username: "alice" }, process.env.JWT_SECRET, { expiresIn: -10 })],
  ])("refuses %s", async (name, makeToken) => {
    await start();
    await expect(connectClient(server, makeToken())).rejects.toThrow("Invalid or expired token");
  });

  it("limits each user to maxConnectionsPerUser simultaneous connections, other users unaffected", async () => {
    await start({ limits: { maxConnectionsPerUser: 2 } });
    const first = await connectAs("alice");
    await connectClient(server, first.token).then((c) => clients.push(c));

    await expect(connectClient(server, first.token)).rejects.toThrow("Too many connections");
    await expect(connectAs("bob")).resolves.toBeDefined();

    first.close();
    const reconnected = await waitFor(() => connectClient(server, first.token).catch(() => null));
    clients.push(reconnected);
    expect(reconnected.socket.connected).toBe(true);
  });

  it("uses the documented default of 5 connections and 5 messages per 10 seconds", async () => {
    await start(); // makes sure DATA_DIR points at a temp directory before server modules load
    const { DEFAULT_LIMITS } = await import("../sockets.js");
    expect(DEFAULT_LIMITS).toEqual({
      messageRateLimit: 5,
      roomsPerMinute: 3,
      maxConnectionsPerUser: 5,
      maxRooms: 50,
      maxRoomsPerUser: 5,
    });
  });
});

describe("what a client receives when it connects", () => {
  it("gets the room list, the history of general and who is there", async () => {
    await start({ seed: { "messages.json": [message("m1", "general", "old-timer", "welcome")] } });
    const alice = await connectAs("alice");

    await waitFor(() => roomUsersOf(alice, "general"));
    expect(eventsOf(alice, "roomList")[0]).toEqual(["general"]);
    expect(eventsOf(alice, "roomMessages")[0]).toMatchObject({ room: "general", messages: [{ id: "m1", text: "welcome" }] });
    expect(roomUsersOf(alice, "general")).toEqual(["alice"]);
  });

  it("falls back to the first room when there is no room called general", async () => {
    await start({ seed: { "rooms.json": ["lobby", "other"] } });
    const alice = await connectAs("alice");

    await waitFor(() => eventsOf(alice, "roomMessages")[0]);
    expect(eventsOf(alice, "roomMessages")[0].room).toBe("lobby");
  });

  it("cleans up image references in old messages that are not our own uploads", async () => {
    await start({
      seed: {
        "messages.json": [
          message("bad", "general", "x", "legacy", { image: "http://evil.example/p.png" }),
          message("good", "general", "x", "ours", { image: "/uploads/11111111-1111-4111-8111-111111111111.png" }),
        ],
      },
    });
    const alice = await connectAs("alice");

    const { messages } = await waitFor(() => eventsOf(alice, "roomMessages")[0]);
    expect(messages.find((m) => m.id === "bad").image).toBeNull();
    expect(messages.find((m) => m.id === "good").image).toBe("/uploads/11111111-1111-4111-8111-111111111111.png");
  });
});

describe("rooms", () => {
  it("creates a room, tells everybody, and remembers it and its owner", async () => {
    await start();
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");

    alice.socket.emit("createRoom", "random");

    await waitFor(() => eventsOf(bob, "roomList").at(-1)?.includes("random"));
    await waitFor(() => eventsOf(alice, "roomList").at(-1)?.includes("random"));
    expect(server.readJson("rooms.json")).toEqual(["general", "random"]);
    expect(server.readJson("roomOwners.json")).toEqual({ random: "alice" });
  });

  it.each([["x"], ["has space"], ["a".repeat(31)], [42], [null], [{ name: "obj" }], [["arr"]]])(
    "rejects the room name %j",
    async (name) => {
      await start();
      const alice = await connectAs("alice");

      alice.socket.emit("createRoom", name);

      const error = await waitFor(() => eventsOf(alice, "roomError")[0]);
      expect(error.message).toBe("Room names must be 2-30 characters (letters, numbers, _ or -)");
      expect(server.store.rooms).toEqual(["general"]);
    }
  );

  it("rejects a room that exists, ignoring case", async () => {
    await start();
    const alice = await connectAs("alice");

    alice.socket.emit("createRoom", "GENERAL");

    expect((await waitFor(() => eventsOf(alice, "roomError")[0])).message).toBe("Room already exists");
  });

  it("gives each user at most maxRoomsPerUser rooms, and the server at most maxRooms", async () => {
    await start({ limits: { roomsPerMinute: 100, maxRoomsPerUser: 2, maxRooms: 4 } });
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");

    for (const name of ["r-one", "r-two", "r-three"]) alice.socket.emit("createRoom", name);
    await waitFor(() => eventsOf(alice, "roomError")[0]);
    expect(eventsOf(alice, "roomError")[0].message).toBe("You can create at most 2 rooms");
    expect(server.store.rooms).toEqual(["general", "r-one", "r-two"]);

    bob.socket.emit("createRoom", "b-one"); // fourth room: still allowed
    await waitFor(() => server.store.rooms.includes("b-one"));
    bob.socket.emit("createRoom", "b-two"); // a fifth would pass the server limit
    expect((await waitFor(() => eventsOf(bob, "roomError")[0])).message).toBe("Room limit reached");
    expect(server.store.rooms).toHaveLength(4);
  });

  it("allows 3 new rooms a minute per user", async () => {
    await start();
    const alice = await connectAs("alice");

    for (const name of ["fast-1", "fast-2", "fast-3", "fast-4"]) alice.socket.emit("createRoom", name);

    expect((await waitFor(() => eventsOf(alice, "roomError")[0])).message).toBe("You're creating rooms too fast");
    expect(server.store.rooms).toEqual(["general", "fast-1", "fast-2", "fast-3"]);
  });

  it("moves a user between rooms and shows only that room's history", async () => {
    await start({
      seed: {
        "rooms.json": ["general", "random"],
        "messages.json": [message("g1", "general", "x", "in general"), message("r1", "random", "x", "in random")],
      },
    });
    const alice = await connectAs("alice");

    alice.socket.emit("joinRoom", "random");

    const joined = await waitFor(() => eventsOf(alice, "roomMessages").find((e) => e.room === "random"));
    expect(joined.messages.map((m) => m.id)).toEqual(["r1"]);
  });

  it.each([["nowhere"], [42], [null], [{ room: "general" }]])("answers joinRoom(%j) with 'No such room'", async (name) => {
    await start();
    const alice = await connectAs("alice");

    alice.socket.emit("joinRoom", name);

    expect((await waitFor(() => eventsOf(alice, "roomError")[0])).message).toBe("No such room");
    expect(roomUsersOf(alice, "general")).toEqual(["alice"]);
  });
});

describe("who is in the room", () => {
  it("lists users as they arrive, move rooms and leave, and lists a user with two connections once", async () => {
    await start({ seed: { "rooms.json": ["general", "random"] } });
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");
    await waitFor(() => roomUsersOf(alice, "general")?.length === 2);
    expect(roomUsersOf(alice, "general").sort()).toEqual(["alice", "bob"]);

    const secondBob = await connectClient(server, bob.token);
    clients.push(secondBob);
    await sleep(150);
    expect(roomUsersOf(alice, "general").sort()).toEqual(["alice", "bob"]);

    bob.socket.emit("joinRoom", "random");
    secondBob.socket.emit("joinRoom", "random");
    await waitFor(() => roomUsersOf(alice, "general")?.join() === "alice");
    await waitFor(() => roomUsersOf(bob, "random")?.join() === "bob");

    secondBob.close();
    bob.close();
    alice.socket.emit("joinRoom", "random");
    await waitFor(() => roomUsersOf(alice, "random")?.join() === "alice");
  });
});

describe("typing", () => {
  it("tells the others in the room, not the typist and not other rooms", async () => {
    await start({ seed: { "rooms.json": ["general", "random"] } });
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");
    const carol = await connectAs("carol", { room: "random" });

    const stoppedBy = (client, name) => eventsOf(client, "userStoppedTyping").filter((e) => e.username === name);

    alice.socket.emit("typing");
    await waitFor(() => eventsOf(bob, "userTyping")[0]);
    alice.socket.emit("stopTyping");
    await waitFor(() => stoppedBy(bob, "alice")[0]);
    await sleep(150);

    expect(eventsOf(bob, "userTyping")).toEqual([{ username: "alice" }]);
    expect(stoppedBy(bob, "alice")).toEqual([{ username: "alice" }]);
    expect(eventsOf(alice, "userTyping")).toEqual([]);
    expect(eventsOf(carol, "userTyping")).toEqual([]);
  });

  it("stops the typing notice in the old room when the typist moves, or disconnects", async () => {
    await start({ seed: { "rooms.json": ["general", "random"] } });
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");

    alice.socket.emit("joinRoom", "random");
    await waitFor(() => eventsOf(bob, "userStoppedTyping").some((e) => e.username === "alice"));

    bob.socket.emit("joinRoom", "random");
    await waitFor(() => roomUsersOf(alice, "random")?.length === 2);
    bob.close();
    await waitFor(() => eventsOf(alice, "userStoppedTyping").some((e) => e.username === "bob"));
    await waitFor(() => roomUsersOf(alice, "random")?.join() === "alice");
  });
});

describe("sending messages", () => {
  it("delivers to the room only and lets the server decide who sent it", async () => {
    await start({ seed: { "rooms.json": ["general", "random"] } });
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");
    const carol = await connectAs("carol", { room: "random" });

    alice.socket.emit("sendMessage", {
      text: "  hello  ",
      username: "admin",
      id: "forged",
      timestamp: "1999-01-01",
      room: "random",
    });

    const delivered = await waitFor(() => received(bob, "hello"));
    expect(delivered).toMatchObject({ username: "alice", text: "hello", room: "general", image: null });
    expect(delivered.id).not.toBe("forged");
    expect(Date.now() - Date.parse(delivered.timestamp)).toBeLessThan(10_000);
    expect(received(alice, "hello")).toBeDefined(); // the sender sees it too
    await sleep(150);
    expect(received(carol, "hello")).toBeUndefined();
    expect(server.readJson("messages.json").map((m) => m.id)).toContain(delivered.id);
  });

  it("ignores messages that are empty, too long, malformed or carry a foreign image", async () => {
    await start();
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");

    for (const bad of [
      { text: "" },
      { text: "   " },
      { text: "x".repeat(2001) },
      { text: 5 },
      { text: "ok", image: "/uploads/../../etc/passwd" },
      { text: "ok", image: "http://evil.example/p.png" },
      { text: "ok", image: "/uploads/11111111-1111-4111-8111-111111111111.png" }, // well-formed, but nobody uploaded it
      null,
      "just a string",
    ]) {
      alice.socket.emit("sendMessage", bad);
    }
    alice.socket.emit("sendMessage", { text: "x".repeat(2000) });

    const last = await waitFor(() => eventsOf(bob, "receiveMessage").at(-1));
    await sleep(150);
    expect(eventsOf(bob, "receiveMessage")).toEqual([last]);
    expect(last.text).toHaveLength(2000);
  });

  it("sends an image on its own, once, and only the sender's own upload", async () => {
    await start();
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");
    const upload = await uploadImage(server, alice.token);

    bob.socket.emit("sendMessage", { text: "", image: upload.imageUrl }); // stolen
    alice.socket.emit("sendMessage", { text: "", image: upload.imageUrl });
    alice.socket.emit("sendMessage", { text: "again", image: upload.imageUrl }); // already used

    const delivered = await waitFor(() => eventsOf(bob, "receiveMessage")[0]);
    await sleep(150);
    expect(eventsOf(bob, "receiveMessage")).toHaveLength(1);
    expect(delivered).toMatchObject({ username: "alice", text: "", image: upload.imageUrl });
    expect(server.store.uploads[upload.fileName].used).toBe(true);
  });

  it("keeps only the newest 200 messages of a room", async () => {
    const seeded = Array.from({ length: 200 }, (_, i) => message(`old-${i}`, "general", "x", `old ${i}`));
    seeded.push(message("other-room", "random", "x", "elsewhere"));
    await start({ seed: { "rooms.json": ["general", "random"], "messages.json": seeded } });
    const alice = await connectAs("alice");

    expect((await waitFor(() => eventsOf(alice, "roomMessages")[0])).messages).toHaveLength(200);
    alice.socket.emit("sendMessage", { text: "the 201st" });
    await waitFor(() => received(alice, "the 201st"));

    const general = server.store.messagesIn("general");
    expect(general).toHaveLength(200);
    expect(general[0].id).toBe("old-1"); // the oldest one made room
    expect(general.at(-1).text).toBe("the 201st");
    expect(server.store.messagesIn("random")).toHaveLength(1);
    expect(server.readJson("messages.json")).toHaveLength(201);
  });
});

describe("editing, deleting and reacting", () => {
  async function aliceSays(text, { image } = {}) {
    const alice = clients.find((c) => c.name === "alice") ?? (await connectAs("alice"));
    alice.name = "alice";
    const bob = clients.find((c) => c.name === "bob") ?? (await connectAs("bob"));
    bob.name = "bob";
    alice.socket.emit("sendMessage", { text, image });
    const sent = await waitFor(() => received(bob, text));
    return { alice, bob, sent };
  }

  it("lets only the author edit, marks the message edited and saves it", async () => {
    await start();
    const { alice, bob, sent } = await aliceSays("first draft");

    bob.socket.emit("editMessage", { id: sent.id, text: "hijacked" });
    for (const bad of [{ id: sent.id, text: "" }, { id: sent.id, text: "x".repeat(2001) }, { id: sent.id, text: 5 }, { id: 5, text: "n" }, { id: "nope", text: "n" }]) {
      alice.socket.emit("editMessage", bad);
    }
    alice.socket.emit("editMessage", { id: sent.id, text: "  final draft  " });

    const edited = await waitFor(() => eventsOf(bob, "messageEdited")[0]);
    await sleep(150);
    expect(eventsOf(bob, "messageEdited")).toHaveLength(1);
    expect(edited).toMatchObject({ id: sent.id, text: "final draft", edited: true, username: "alice" });
    expect(server.readJson("messages.json").find((m) => m.id === sent.id)).toMatchObject({ text: "final draft", edited: true });
  });

  it("keeps the image when the caption of an image message is edited", async () => {
    await start();
    const aliceFirst = await connectAs("alice");
    const upload = await uploadImage(server, aliceFirst.token);
    aliceFirst.socket.emit("sendMessage", { text: "", image: upload.imageUrl });
    const sent = await waitFor(() => eventsOf(aliceFirst, "receiveMessage")[0]);

    aliceFirst.socket.emit("editMessage", { id: sent.id, text: "a caption" });

    const edited = await waitFor(() => eventsOf(aliceFirst, "messageEdited")[0]);
    expect(edited).toMatchObject({ text: "a caption", image: upload.imageUrl });
  });

  it("lets only the author delete, and tells the room", async () => {
    await start();
    const { alice, bob, sent } = await aliceSays("to be removed");

    bob.socket.emit("deleteMessage", { id: sent.id });
    await sleep(200);
    // somebody else asking for it changes nothing: still there, nobody was told
    expect(server.store.findMessage(sent.id)).toBeDefined();
    expect(eventsOf(alice, "messageDeleted")).toEqual([]);
    expect(eventsOf(bob, "messageDeleted")).toEqual([]);

    alice.socket.emit("deleteMessage", { id: "unknown" });
    alice.socket.emit("deleteMessage", { id: 7 });
    alice.socket.emit("deleteMessage", { id: sent.id });
    alice.socket.emit("deleteMessage", { id: sent.id }); // already gone

    const gone = await waitFor(() => eventsOf(bob, "messageDeleted")[0]);
    await sleep(150);
    expect(eventsOf(bob, "messageDeleted")).toEqual([{ id: sent.id, room: "general" }]);
    expect(gone.id).toBe(sent.id);
    expect(server.store.findMessage(sent.id)).toBeUndefined();
    expect(server.readJson("messages.json")).toEqual([]);
  });

  it("removes the uploaded file together with its message", async () => {
    await start();
    const alice = await connectAs("alice");
    const upload = await uploadImage(server, alice.token);
    alice.socket.emit("sendMessage", { text: "", image: upload.imageUrl });
    const sent = await waitFor(() => eventsOf(alice, "receiveMessage")[0]);
    expect(fs.existsSync(server.path("uploads", upload.fileName))).toBe(true);

    alice.socket.emit("deleteMessage", { id: sent.id });

    await waitFor(() => !fs.existsSync(server.path("uploads", upload.fileName)));
    expect(server.store.uploads[upload.fileName]).toBeUndefined();
    expect(server.readJson("uploads.json")).toEqual({});
  });

  it("keeps a file while another message still shows it", async () => {
    const image = "/uploads/22222222-2222-4222-8222-222222222222.png";
    await start({
      seed: {
        "messages.json": [message("m1", "general", "alice", "one", { image }), message("m2", "general", "bob", "two", { image })],
      },
    });
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");
    fs.writeFileSync(server.path("uploads", "22222222-2222-4222-8222-222222222222.png"), "x");

    alice.socket.emit("deleteMessage", { id: "m1" });
    await waitFor(() => eventsOf(bob, "messageDeleted")[0]);
    await sleep(150);
    expect(fs.existsSync(server.path("uploads", "22222222-2222-4222-8222-222222222222.png"))).toBe(true);

    bob.socket.emit("deleteMessage", { id: "m2" });
    await waitFor(() => !fs.existsSync(server.path("uploads", "22222222-2222-4222-8222-222222222222.png")));
  });

  it("toggles reactions per user, shows them to the room and saves them", async () => {
    await start();
    const { alice, bob, sent } = await aliceSays("react to me");
    const reactionsAfter = async (count) => (await waitFor(() => eventsOf(alice, "reactionUpdated")[count - 1])).reactions;

    bob.socket.emit("toggleReaction", { id: sent.id, emoji: "👍" });
    expect(await reactionsAfter(1)).toEqual({ "👍": ["bob"] });
    alice.socket.emit("toggleReaction", { id: sent.id, emoji: "👍" });
    expect(await reactionsAfter(2)).toEqual({ "👍": ["bob", "alice"] });
    bob.socket.emit("toggleReaction", { id: sent.id, emoji: "👍" });
    expect(await reactionsAfter(3)).toEqual({ "👍": ["alice"] });
    alice.socket.emit("toggleReaction", { id: sent.id, emoji: "👍" });
    expect(await reactionsAfter(4)).toEqual({});
    bob.socket.emit("toggleReaction", { id: sent.id, emoji: "🎉" });
    expect(await reactionsAfter(5)).toEqual({ "🎉": ["bob"] });
    expect(server.readJson("messages.json")[0].reactions).toEqual({ "🎉": ["bob"] });
  });

  it("ignores reactions that are empty, too long, malformed or for unknown messages", async () => {
    await start();
    const { alice, bob, sent } = await aliceSays("be careful");

    for (const bad of [
      { id: sent.id, emoji: "" },
      { id: sent.id, emoji: "123456789" },
      { id: sent.id, emoji: 5 },
      { id: 5, emoji: "👍" },
      { id: "nope", emoji: "👍" },
    ]) {
      bob.socket.emit("toggleReaction", bad);
    }
    alice.socket.emit("toggleReaction", { id: sent.id, emoji: "✅" });

    const update = await waitFor(() => eventsOf(bob, "reactionUpdated")[0]);
    await sleep(150);
    expect(eventsOf(bob, "reactionUpdated")).toHaveLength(1);
    expect(update.reactions).toEqual({ "✅": ["alice"] });
  });

  it("treats emoji named like Object.prototype members as ordinary reactions", async () => {
    await start();
    const { bob, sent } = await aliceSays("prototype");

    bob.socket.emit("toggleReaction", { id: sent.id, emoji: "toString" });
    bob.socket.emit("toggleReaction", { id: sent.id, emoji: "valueOf" });

    const last = await waitFor(() => eventsOf(bob, "reactionUpdated")[1]);
    expect(Object.keys(last.reactions).sort()).toEqual(["toString", "valueOf"]);
    expect(last.reactions.toString).toEqual(["bob"]);
  });
});

describe("message rate limit", () => {
  it("allows messageRateLimit actions, then says so, without affecting other users", async () => {
    await start({ limits: { messageRateLimit: 3 } });
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");

    for (let i = 1; i <= 5; i++) alice.socket.emit("sendMessage", { text: `rapid ${i}` });
    await waitFor(() => eventsOf(alice, "rateLimitExceeded").length === 2);
    await waitFor(() => eventsOf(bob, "receiveMessage").length === 3);

    expect(eventsOf(alice, "rateLimitExceeded")[0]).toEqual({ message: "You're sending messages too fast" });
    expect(eventsOf(bob, "receiveMessage").map((m) => m.text)).toEqual(["rapid 1", "rapid 2", "rapid 3"]);

    bob.socket.emit("sendMessage", { text: "bob is fine" });
    await waitFor(() => received(alice, "bob is fine"));
  });

  it("is one budget per user across connections, and also covers edit, delete and react", async () => {
    await start({ limits: { messageRateLimit: 3 } });
    const alice = await connectAs("alice");
    const aliceSecond = await connectClient(server, alice.token);
    clients.push(aliceSecond);

    alice.socket.emit("sendMessage", { text: "one" });
    await waitFor(() => received(alice, "one"));
    aliceSecond.socket.emit("sendMessage", { text: "two" });
    const sent = await waitFor(() => received(alice, "two"));
    alice.socket.emit("sendMessage", { text: "three" });
    await waitFor(() => received(alice, "three"));

    aliceSecond.socket.emit("sendMessage", { text: "four" });
    alice.socket.emit("toggleReaction", { id: sent.id, emoji: "👍" });
    alice.socket.emit("editMessage", { id: sent.id, text: "edited" });
    alice.socket.emit("deleteMessage", { id: sent.id });

    await waitFor(() => eventsOf(alice, "rateLimitExceeded").length + eventsOf(aliceSecond, "rateLimitExceeded").length === 4);
    expect(received(alice, "four")).toBeUndefined();
    expect(server.store.findMessage(sent.id).text).toBe("two");
  });
});

describe("bad input and shutting down", () => {
  it("shrugs off null and primitive payloads for every event and keeps serving", async () => {
    await start();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");

    for (const event of ["createRoom", "joinRoom", "sendMessage", "editMessage", "deleteMessage", "toggleReaction", "typing", "stopTyping"]) {
      for (const payload of [null, undefined, 0, "text", true, [], { id: {}, emoji: {}, text: {} }]) {
        alice.socket.emit(event, payload);
      }
    }
    alice.socket.emit("sendMessage", { text: "still alive" });

    await waitFor(() => received(bob, "still alive"));
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("logs a handler that throws instead of crashing", async () => {
    await start();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const alice = await connectAs("alice");
    const bob = await connectAs("bob");
    vi.spyOn(server.store, "findMessage").mockImplementationOnce(() => {
      throw new Error("boom");
    });

    alice.socket.emit("deleteMessage", { id: "anything" });
    alice.socket.emit("sendMessage", { text: "after the failure" });

    await waitFor(() => received(bob, "after the failure"));
    expect(errorSpy).toHaveBeenCalledWith("socket handler failed:", expect.objectContaining({ message: "boom" }));
    errorSpy.mockRestore();
  });

  it("disconnects everybody when the server is closed", async () => {
    await start();
    const alice = await connectAs("alice");
    expect(alice.socket.connected).toBe(true);

    await server.stop();
    server = null;

    await waitFor(() => !alice.socket.connected);
  });
});
