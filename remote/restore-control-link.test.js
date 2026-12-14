const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { once } = require("node:events");
const { restoreControlLink } = require("./restore-control-link.js");

async function fixture(t) {
  // Keep paths below the Unix socket length limit on both test platforms.
  const root = fs.mkdtempSync("/tmp/ctl-");
  const home = path.join(root, "home");
  const dir = path.join(home, "app-server-control");
  const link = path.join(dir, "app-server-control.sock");
  const parent = path.join(root, "codex-daemon-" + process.getuid());
  const socket = path.join(parent, crypto.createHash("sha256").update(link).digest("hex"));
  const listener = net.createServer();
  t.after(() => {
    listener.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(parent, { mode: 0o700 });
  listener.listen(socket);
  await once(listener, "listening");
  fs.chmodSync(socket, 0o600);
  const repair = identify => restoreControlLink(home, root, identify);
  return { home, dir, parent, socket, link, repair };
}

test("concurrent repairs restore only the matching service and are idempotent", async t => {
  const { home, dir, socket, link, repair } = await fixture(t);
  fs.rmdirSync(dir);
  const identify = async candidate => {
    assert.equal(candidate, socket);
    return home;
  };
  assert.deepEqual(await Promise.all([repair(identify), repair(identify)]), [true, false]);
  assert.equal(fs.readlinkSync(link), socket);
  assert.equal(await repair(assert.fail), false);
});

test("failed handshake or wrong Codex home leaves the entry missing", async t => {
  const { link, repair } = await fixture(t);
  await assert.rejects(repair(async () => { throw new Error("timeout"); }), /timeout/);
  await assert.rejects(repair(async () => "/other"), /different Codex home/);
  assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
});

test("refuses public paths, swapped listeners and unexpected socket types", async t => {
  const { home, dir, parent, socket, link, repair } = await fixture(t);
  for (const entry of [dir, parent, socket]) {
    fs.chmodSync(entry, 0o777);
    await assert.rejects(repair(async () => home), /permissions/);
    fs.chmodSync(entry, entry === socket ? 0o600 : 0o700);
  }
  await assert.rejects(repair(async () => {
    fs.renameSync(socket, socket + ".old");
    fs.writeFileSync(socket, "", { mode: 0o600 });
    return home;
  }), /type/);
  assert.equal(fs.existsSync(link), false);
});

test("an entry created during the handshake wins, even a dangling symlink", async t => {
  const { home, link, repair } = await fixture(t);
  assert.equal(await repair(async () => {
    fs.symlinkSync("other", link);
    return home;
  }), false);
  assert.equal(await repair(assert.fail), false);
  assert.equal(fs.readlinkSync(link), "other");
});
