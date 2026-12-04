// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// The store reads its files through paths.js, which reads DATA_DIR when it is
// first imported, so point DATA_DIR at a throwaway directory before importing.
let tempRoot;
let createStore;
let MAX_HISTORY;

const serverFile = (name) => path.join(tempRoot, "server", name);
const writeJson = (name, content) => fs.writeFileSync(serverFile(name), JSON.stringify(content));
const readJson = (name) => JSON.parse(fs.readFileSync(serverFile(name), "utf-8"));

const FILE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.png";
const PATH_A = `/uploads/${FILE_A}`;
const msg = (id, room, extra = {}) => ({ id, room, username: "alice", text: id, image: null, ...extra });

beforeAll(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chatapp-store-test-"));
  fs.mkdirSync(path.join(tempRoot, "server"));
  fs.mkdirSync(path.join(tempRoot, "uploads"));
  process.env.DATA_DIR = tempRoot;

  ({ createStore, MAX_HISTORY } = await import("../store.js"));
});

afterAll(() => {
  vi.restoreAllMocks();
  delete process.env.DATA_DIR;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
  for (const dir of ["server", "uploads"]) {
    for (const entry of fs.readdirSync(path.join(tempRoot, dir))) fs.rmSync(path.join(tempRoot, dir, entry), { recursive: true });
  }
});

describe("createStore", () => {
  it("starts empty, with the default room, when nothing has been saved", () => {
    const store = createStore();
    expect(store.rooms).toEqual(["general"]);
    expect(store.messages).toEqual([]);
    expect(store.uploads).toEqual({});
    expect(store.roomOwners.size).toBe(0);
  });

  it("loads what was saved", () => {
    writeJson("rooms.json", ["general", "dev"]);
    writeJson("roomOwners.json", { dev: "alice" });
    writeJson("messages.json", [msg("m1", "dev")]);
    writeJson("uploads.json", { [FILE_A]: { owner: "alice", used: true } });

    const store = createStore();
    expect(store.rooms).toEqual(["general", "dev"]);
    expect(store.roomOwners.get("dev")).toBe("alice");
    expect(store.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(store.uploads[FILE_A].owner).toBe("alice");
  });

  it("drops image references that are not our own upload paths, and keeps the rest of the message", () => {
    writeJson("messages.json", [
      msg("bad1", "general", { image: "http://evil.example/p.png" }),
      msg("bad2", "general", { image: "/uploads/../../etc/passwd" }),
      msg("good", "general", { image: PATH_A }),
      msg("none", "general"),
    ]);

    const byId = Object.fromEntries(createStore().messages.map((m) => [m.id, m]));
    expect(byId.bad1).toMatchObject({ image: null, text: "bad1" });
    expect(byId.bad2.image).toBeNull();
    expect(byId.good.image).toBe(PATH_A);
    expect(byId.none.image).toBeNull();
  });
});

describe("uploads", () => {
  it("records who uploaded a file, unused, and saves the registry", () => {
    const store = createStore();
    store.recordUpload(FILE_A, "alice");

    expect(store.uploads[FILE_A]).toMatchObject({ owner: "alice", used: false });
    expect(Date.parse(store.uploads[FILE_A].createdAt)).not.toBeNaN();
    expect(readJson("uploads.json")[FILE_A].owner).toBe("alice");
  });

  it("lets the owner claim an upload exactly once", () => {
    const store = createStore();
    store.recordUpload(FILE_A, "alice");

    expect(store.claimUpload(PATH_A, "alice")).toBe(true);
    expect(store.uploads[FILE_A].used).toBe(true);
    expect(readJson("uploads.json")[FILE_A].used).toBe(true);
    expect(store.claimUpload(PATH_A, "alice")).toBe(false);
  });

  it("refuses to hand an upload to anybody else", () => {
    const store = createStore();
    store.recordUpload(FILE_A, "alice");

    expect(store.claimUpload(PATH_A, "bob")).toBe(false);
    expect(store.uploads[FILE_A].used).toBe(false);
  });

  it.each([
    ["an unknown upload", "/uploads/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.png"],
    ["a path outside /uploads", "/etc/passwd"],
    ["a full URL", `http://localhost:5000${PATH_A}`],
    ["traversal", `/uploads/../server/users.json`],
    ["a name from Object.prototype", "/uploads/toString"],
    ["a number", 42],
    ["null", null],
  ])("refuses %s", (name, value) => {
    const store = createStore();
    store.recordUpload(FILE_A, "alice");
    expect(store.claimUpload(value, "alice")).toBe(false);
  });
});

describe("releaseImage", () => {
  const fileOnDisk = () => path.join(tempRoot, "uploads", FILE_A);

  it("deletes the file and the registry entry when no message shows the image any more", async () => {
    const store = createStore();
    store.recordUpload(FILE_A, "alice");
    fs.writeFileSync(fileOnDisk(), "png");

    store.releaseImage(PATH_A);

    await vi.waitFor(() => expect(fs.existsSync(fileOnDisk())).toBe(false));
    expect(store.uploads[FILE_A]).toBeUndefined();
    expect(readJson("uploads.json")).toEqual({});
  });

  it("keeps the file while another message still shows it", async () => {
    const store = createStore();
    store.recordUpload(FILE_A, "alice");
    fs.writeFileSync(fileOnDisk(), "png");
    store.messages.push(msg("still-here", "general", { image: PATH_A }));

    store.releaseImage(PATH_A);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(fs.existsSync(fileOnDisk())).toBe(true);
    expect(store.uploads[FILE_A]).toBeDefined();
  });

  it("only touches files of our own upload format", async () => {
    const outside = path.join(tempRoot, "server", "secret.txt");
    fs.writeFileSync(outside, "keep me");
    const store = createStore();

    store.releaseImage("/uploads/../server/secret.txt");
    store.releaseImage("../server/secret.txt");
    store.releaseImage(null);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(fs.readFileSync(outside, "utf-8")).toBe("keep me");
  });

  it("removes the file from the directory the store was given", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "chatapp-store-uploads-"));
    try {
      fs.writeFileSync(path.join(other, FILE_A), "png");
      const store = createStore({ uploadsDir: other });

      store.releaseImage(PATH_A);

      await vi.waitFor(() => expect(fs.existsSync(path.join(other, FILE_A))).toBe(false));
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("messages", () => {
  it("adds a message and saves it", () => {
    const store = createStore();
    store.addMessage(msg("m1", "general"));

    expect(store.findMessage("m1")).toMatchObject({ room: "general" });
    expect(readJson("messages.json").map((m) => m.id)).toEqual(["m1"]);
  });

  it("returns the messages of one room only", () => {
    const store = createStore();
    store.addMessage(msg("g1", "general"));
    store.addMessage(msg("r1", "random"));
    store.addMessage(msg("g2", "general"));

    expect(store.messagesIn("general").map((m) => m.id)).toEqual(["g1", "g2"]);
    expect(store.messagesIn("nowhere")).toEqual([]);
  });

  it("removes a message and saves the rest", () => {
    const store = createStore();
    store.addMessage(msg("m1", "general"));
    store.addMessage(msg("m2", "general"));

    store.removeMessage("m1");

    expect(store.findMessage("m1")).toBeUndefined();
    expect(readJson("messages.json").map((m) => m.id)).toEqual(["m2"]);
  });

  it("keeps exactly MAX_HISTORY messages per room without dropping any", () => {
    expect(MAX_HISTORY).toBe(200);
    const store = createStore();
    for (let i = 0; i < MAX_HISTORY; i++) store.addMessage(msg(`g${i}`, "general"));
    expect(store.messagesIn("general")).toHaveLength(MAX_HISTORY);
    expect(store.findMessage("g0")).toBeDefined();
  });

  it("drops the oldest messages of a room that went over, leaving other rooms alone", () => {
    const store = createStore();
    store.addMessage(msg("r0", "random"));
    for (let i = 0; i < MAX_HISTORY + 2; i++) store.addMessage(msg(`g${i}`, "general"));

    expect(store.messagesIn("general")).toHaveLength(MAX_HISTORY);
    expect(store.findMessage("g0")).toBeUndefined();
    expect(store.findMessage("g1")).toBeUndefined();
    expect(store.findMessage("g2")).toBeDefined();
    expect(store.findMessage("r0")).toBeDefined();
    expect(readJson("messages.json")).toHaveLength(MAX_HISTORY + 1);
  });
});

describe("rooms", () => {
  it("counts the rooms a user owns, case-sensitively by username", () => {
    const store = createStore();
    store.roomOwners.set("one", "alice");
    store.roomOwners.set("two", "alice");
    store.roomOwners.set("three", "bob");

    expect(store.ownedRoomCount("alice")).toBe(2);
    expect(store.ownedRoomCount("bob")).toBe(1);
    expect(store.ownedRoomCount("carol")).toBe(0);
  });

  it("saves rooms together with their owners", () => {
    const store = createStore();
    store.rooms.push("dev");
    store.roomOwners.set("dev", "alice");

    store.saveRooms();

    expect(readJson("rooms.json")).toEqual(["general", "dev"]);
    expect(readJson("roomOwners.json")).toEqual({ dev: "alice" });
  });
});
