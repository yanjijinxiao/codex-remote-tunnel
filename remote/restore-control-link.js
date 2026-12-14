const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { UnixWebSocket } = require("./probe-codex-app-server.js");

function privateEntry(file, type) {
  const st = fs.lstatSync(file);
  if (st.uid !== process.getuid() || (st.mode & 0o077) || !st[type]()) {
    throw new Error("unexpected owner, permissions or type");
  }
  return st;
}

async function identify(socket) {
  const client = new UnixWebSocket(socket, 1500);
  try {
    await client.connect();
    const result = await client.request("initialize", {
      clientInfo: { name: "codex_tunnel_health", version: "1.0.0" },
    });
    client.notify("initialized", {});
    return result.codexHome;
  } finally {
    client.close();
  }
}

// Linux Codex publishes its per-user socket via a link in CODEX_HOME.
// Reconstruct only the exact default mapping; never scan or replace entries.
async function restoreControlLink(home, runtime = "/tmp", identifyServer = identify) {
  const dir = path.join(home, "app-server-control");
  const link = path.join(dir, "app-server-control.sock");
  if (fs.lstatSync(link, { throwIfNoEntry: false })) return false;
  const parent = path.join(runtime, "codex-daemon-" + process.getuid());
  const socket = path.join(parent, crypto.createHash("sha256").update(link).digest("hex"));
  privateEntry(parent, "isDirectory");
  const before = privateEntry(socket, "isSocket");
  if (await identifyServer(socket) !== home) throw new Error("different Codex home");

  privateEntry(parent, "isDirectory");
  const after = privateEntry(socket, "isSocket");
  if (before.dev !== after.dev || before.ino !== after.ino) throw new Error("listener changed");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  privateEntry(dir, "isDirectory");
  try {
    fs.symlinkSync(socket, link);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

if (require.main === module) {
  restoreControlLink(path.resolve(process.argv[2])).catch(error => {
    console.error("control link not restored:", error.code || error.message);
    process.exitCode = 1;
  });
}
module.exports = { restoreControlLink };
