// Starts the real chat server inside the test process (on a random port), so
// the code it runs is visible to coverage and a test can look at the store
// directly. serverProcess.js starts it as a separate process instead, which is
// the right tool when a crash or the startup script is what is being tested.
//
// The data files are read from DATA_DIR when the server modules are first
// imported, so they are imported lazily here, after DATA_DIR points at a
// throwaway directory. A test file must therefore not import server modules
// that touch the files (users, store, chatServer, ...) at the top level.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let dataDir = null;
let chatServerModule = null;

async function loadModule() {
  if (chatServerModule) return chatServerModule;

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chatapp-inproc-"));
  fs.mkdirSync(path.join(dataDir, "server"));
  fs.mkdirSync(path.join(dataDir, "uploads"));
  process.env.DATA_DIR = dataDir;

  chatServerModule = await import("../../chatServer.js");
  return chatServerModule;
}

function emptyDataDir() {
  for (const sub of ["server", "uploads"]) {
    for (const entry of fs.readdirSync(path.join(dataDir, sub))) {
      fs.rmSync(path.join(dataDir, sub, entry), { recursive: true, force: true });
    }
  }
}

// `seed` maps a file name in server/ to its JSON content. Every call starts
// from empty data, so servers started one after another do not see each other.
// The limits are generous by default; tests of a limit pass their own, and
// `null` for authLimit/uploadLimit means "the app's real default".
export async function startInProcessServer({
  seed = {},
  limits = {},
  authLimit = 1000,
  uploadLimit = 1000,
  clientOrigin = "http://localhost:5173",
} = {}) {
  const { createChatServer } = await loadModule();

  emptyDataDir();
  for (const [name, content] of Object.entries(seed)) {
    fs.writeFileSync(path.join(dataDir, "server", name), JSON.stringify(content));
  }

  const chat = createChatServer({
    clientOrigin,
    limits: { messageRateLimit: 1000, maxConnectionsPerUser: 100, ...limits },
    authLimit: authLimit ?? undefined,
    uploadLimit: uploadLimit ?? undefined,
  });
  await new Promise((resolve) => chat.server.listen(0, resolve));
  const { port } = chat.server.address();

  return {
    ...chat,
    port,
    dir: dataDir,
    url: `http://localhost:${port}`,
    path: (...parts) => path.join(dataDir, ...parts),
    readJson: (name) => JSON.parse(fs.readFileSync(path.join(dataDir, "server", name), "utf-8")),
    stop: () => chat.close(),
  };
}

// Call once, after the last test of a file.
export function removeInProcessData() {
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
  dataDir = null;
  chatServerModule = null;
}
