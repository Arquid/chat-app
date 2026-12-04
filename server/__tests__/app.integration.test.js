// @vitest-environment node
//
// The Express app (register, login, upload, errors) running inside the test
// process, so its code is covered. The server-as-a-process tests in
// hardening.integration.test.js and httpHardening.integration.test.js still
// cover what only a real process can show (crashes, startup).
import fs from "node:fs";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startInProcessServer, removeInProcessData } from "./helpers/chatServer.js";
import { PNG_BYTES, register } from "./helpers/serverProcess.js";

vi.setConfig({ testTimeout: 30000, hookTimeout: 60000 });

const post = (server, route, body) =>
  fetch(server.url + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const upload = (server, token, { content = PNG_BYTES, type = "image/png", name = "pic.png", field = "image" } = {}) => {
  const form = new FormData();
  if (content !== null) form.append(field, new Blob([content], { type }), name);
  return fetch(server.url + "/upload", { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: form });
};

afterAll(() => removeInProcessData());

describe("register and login", () => {
  let server;

  beforeAll(async () => {
    server = await startInProcessServer();
  });
  afterAll(() => server.stop());

  it("registers a user and returns a token plus the username", async () => {
    const response = await post(server, "/auth/register", { username: "alice", password: "password123" });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ token: expect.any(String), username: "alice" });
    expect(jwt.verify(body.token, process.env.JWT_SECRET).username).toBe("alice");
  });

  it("logs the same user in again", async () => {
    const response = await post(server, "/auth/login", { username: "ALICE", password: "password123" });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.username).toBe("ALICE"); // the login echoes what was typed, the token holds the registered name
    expect(jwt.verify(body.token, process.env.JWT_SECRET).username).toBe("alice");
  });

  it.each([
    [{ username: "ab", password: "password123" }, "Username must be 3-20 characters (letters, numbers, _ or -)"],
    [{ username: "has space", password: "password123" }, "Username must be 3-20 characters (letters, numbers, _ or -)"],
    [{ username: "a".repeat(21), password: "password123" }, "Username must be 3-20 characters (letters, numbers, _ or -)"],
    [{ username: 42, password: "password123" }, "Username must be 3-20 characters (letters, numbers, _ or -)"],
    [{ username: "validname", password: "short" }, "Password must be at least 8 characters"],
    [{ username: "validname", password: 12345678 }, "Password must be at least 8 characters"],
    [{}, "Username must be 3-20 characters (letters, numbers, _ or -)"],
  ])("rejects registration %j with a 400", async (body, message) => {
    const response = await post(server, "/auth/register", body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: message });
  });

  it.each([{}, { username: "alice" }, { password: "password123" }, { username: 1, password: 2 }])(
    "rejects login %j with a 400",
    async (body) => {
      const response = await post(server, "/auth/login", body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Username and password required" });
    }
  );

  it("answers a taken name with 409 and a wrong password with 401", async () => {
    const taken = await post(server, "/auth/register", { username: "Alice", password: "password123" });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toEqual({ error: "Username already taken" });

    const wrong = await post(server, "/auth/login", { username: "alice", password: "not-the-password" });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "Invalid username or password" });
  });

  it("treats a request without a JSON body as missing fields", async () => {
    const response = await fetch(server.url + "/auth/login", { method: "POST" });
    expect(response.status).toBe(400);
  });
});

describe("rate limits on the HTTP routes", () => {
  let server;

  afterEach(() => server.stop());

  it("blocks login and register after authLimit requests, with an explanation", async () => {
    server = await startInProcessServer({ authLimit: 3 });

    for (let i = 0; i < 3; i++) {
      const response = await post(server, "/auth/register", { username: `limited${i}`, password: "password123" });
      expect(response.status).toBe(200);
    }
    const blocked = await post(server, "/auth/login", { username: "limited0", password: "password123" });

    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "Too many attempts, please try again later" });
    expect(blocked.headers.has("ratelimit") || blocked.headers.has("ratelimit-limit")).toBe(true);
    expect(blocked.headers.has("x-ratelimit-limit")).toBe(false); // legacy headers are off
  });

  it("blocks uploads after uploadLimit requests", async () => {
    server = await startInProcessServer({ uploadLimit: 2 });
    const token = await register(server, "uploader");

    expect((await upload(server, token)).status).toBe(200);
    expect((await upload(server, token)).status).toBe(200);
    const blocked = await upload(server, token);

    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "Too many uploads, please try again later" });
  });

  it("uses the documented limits when none are given", async () => {
    server = await startInProcessServer({ authLimit: null, uploadLimit: null });

    let status;
    for (let i = 0; i < 11; i++) {
      status = (await post(server, "/auth/login", { username: "nobody", password: "password123" })).status;
    }
    expect(status).toBe(429); // 10 requests per 15 minutes
  });
});

describe("uploads", () => {
  let server;
  let token;

  beforeAll(async () => {
    server = await startInProcessServer();
    token = await register(server, "alice");
  });
  afterAll(() => server.stop());

  it.each([
    ["image/png", ".png"],
    ["image/jpeg", ".jpg"],
    ["image/webp", ".webp"],
  ])("accepts %s, saves it under a random name ending in %s and registers the owner", async (type, extension) => {
    const response = await upload(server, token, { type, name: "../../my holiday.exe" });
    const { imageUrl } = await response.json();
    const fileName = imageUrl.split("/").pop();

    expect(response.status).toBe(200);
    expect(imageUrl).toMatch(new RegExp(`^/uploads/[0-9a-f-]{36}\\${extension}$`));
    expect(fs.existsSync(server.path("uploads", fileName))).toBe(true);
    expect(server.store.uploads[fileName]).toMatchObject({ owner: "alice", used: false });
    expect(server.readJson("uploads.json")[fileName].owner).toBe("alice");
  });

  it("requires a token", async () => {
    const response = await upload(server, null);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required" });
  });

  it("rejects a header that is not a Bearer token", async () => {
    const response = await fetch(server.url + "/upload", { method: "POST", headers: { Authorization: `Token ${token}` } });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required" });
  });

  it("rejects garbage, wrongly signed and expired tokens", async () => {
    const forged = jwt.sign({ username: "alice" }, "some-other-secret");
    const expired = jwt.sign({ username: "alice" }, process.env.JWT_SECRET, { expiresIn: -10 });

    for (const bad of ["garbage", forged, expired]) {
      const response = await upload(server, bad);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Invalid or expired token" });
    }
  });

  it("rejects files that are not JPEG, PNG or WEBP", async () => {
    for (const type of ["text/html", "image/svg+xml", "application/pdf", "image/gif"]) {
      const response = await upload(server, token, { type, content: "<svg/>" });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Only JPEG, PNG, and WEBP images are allowed" });
    }
  });

  it("answers a request without a file with a 400", async () => {
    const response = await upload(server, token, { content: null });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "No image provided" });
  });

  it("answers a file in the wrong form field with a 400", async () => {
    const response = await upload(server, token, { field: "photo" });
    expect(response.status).toBe(400);
  });

  it("rejects files over 2 MB and leaves nothing on disk", async () => {
    const before = fs.readdirSync(server.path("uploads")).length;
    const response = await upload(server, token, { content: Buffer.alloc(2 * 1024 * 1024 + 1, 1) });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/too large/i);
    expect(fs.readdirSync(server.path("uploads")).length).toBe(before);
  });

  it("serves an uploaded file back, byte for byte", async () => {
    const { imageUrl } = await (await upload(server, token)).json();
    const response = await fetch(server.url + imageUrl);

    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
  });
});

describe("unexpected failures", () => {
  let server;
  let errorSpy;

  beforeEach(async () => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    server = await startInProcessServer();
    await register(server, "alice");
  });
  afterEach(async () => {
    errorSpy.mockRestore();
    await server.stop();
  });

  it("logs a damaged user store and answers with a generic 500", async () => {
    fs.writeFileSync(server.path("server", "users.json"), "{ not json");

    const response = await post(server, "/auth/login", { username: "alice", password: "password123" });
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: "Internal server error" });
    expect(text).not.toMatch(/JSON|Syntax|users\.json/);
    expect(errorSpy).toHaveBeenCalledWith("POST /auth/login failed:", expect.any(SyntaxError));
  });

  it("answers broken JSON with a 400 and does not log it as a failure", async () => {
    const response = await fetch(server.url + "/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{ broken",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON" });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("answers an unknown route with a JSON 404", async () => {
    const response = await fetch(server.url + "/nothing-here");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
  });
});
