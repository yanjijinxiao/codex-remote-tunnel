const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function shell(t, body, decision = "fresh") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-routing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "auth-refresh-policy.py"), `print('${JSON.stringify({ state: decision })}')\n`);
  const setup = `source "$1"
STATE_DIR="$2"
LOG="$2/log"
AUTH_CHECK_FILE="$2/auth-check"
CONTROL_PENDING_FILE="$2/pending"
CONTROL_PROBE_FAIL_FILE="$2/probe-fail"
CONTROL_VERIFIED_FILE="$2/verified"
run_remote() { echo '{}' ; }
sync_auth() { echo sync >> "$STATE_DIR/syncs"; }
`;
  const result = spawnSync("/bin/bash", ["-c", setup + body, "test", path.join(__dirname, "check-tunnel.sh"), dir], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

test("expired auth is repaired independently of route HTTP status", t => {
  shell(t, `
PROXY_KIND=upstream
proactive_auth_check
[ -f "$STATE_DIR/syncs" ] && [ -f "$CONTROL_PENDING_FILE" ]
`, "sync-needed");
});
test("auth checks respect five-minute interval", t => {
  shell(t, `
write_number "$AUTH_CHECK_FILE" "$(date +%s)"
run_remote() { exit 80; }
proactive_auth_check
[ ! -f "$STATE_DIR/syncs" ]
`, "sync-needed");
});
test("fresh and mismatched credentials are not overwritten", t => {
  for (const decision of ["fresh", "blocked"]) shell(t, `
proactive_auth_check || true
[ ! -f "$STATE_DIR/syncs" ]
`, decision);
});
test("SSH failure never causes credential copying", t => {
  shell(t, `
run_remote() { return 255; }
proactive_auth_check || true
[ ! -f "$STATE_DIR/syncs" ]
`, "sync-needed");
});
test("auth sync failure does not mark verification successful", t => {
  shell(t, `
sync_auth() { return 1; }
proactive_auth_check || true
[ ! -f "$CONTROL_VERIFIED_FILE" ] && [ ! -f "$CONTROL_PENDING_FILE" ]
`, "sync-needed");
});
test("healthy proxy avoids an extra model catalog request", t => {
  shell(t, `
proxy_check() { PROXY_KIND=ok; return 0; }
authenticated_models_check() { exit 80; }
primary_route_check
`);
});
test("HTTP 500 can fall back to an authenticated success", t => {
  shell(t, `
proxy_check() { PROXY_KIND=upstream; PROXY_RESULT=HTTP500; return 1; }
authenticated_models_check() { AUTHENTICATED_RESULT='http=200 content-type=application/json'; return 0; }
primary_route_check
[ "$PROXY_KIND" = ok ]
`);
});
test("authenticated failure remains unhealthy and does not recycle SSH", t => {
  shell(t, `
proxy_check() { PROXY_KIND=upstream; PROXY_RESULT=HTTP500; return 1; }
authenticated_models_check() { AUTHENTICATED_RESULT=http500; AUTHENTICATED_STATUS=0; return 1; }
if primary_route_check; then exit 80; fi
[ "$PROXY_KIND" = upstream ]
`);
});
test("SSH failures do not trigger a second full network probe", t => {
  shell(t, `
proxy_check() { PROXY_KIND=ssh; return 1; }
authenticated_models_check() { exit 80; }
if primary_route_check; then exit 81; fi
`);
});
test("public transport probe uses GET, not HEAD", t => {
  shell(t, `
run_remote() {
  case "$1" in *' -I '*) return 80;; esac
  printf 'HTTP/1.1 401 Unauthorized content-type=application/json cf-mitigated='
}
proxy_check
`);
});

test("startup never terminates an existing remote listener", () => {
  const source = fs.readFileSync(path.join(__dirname, 'run-tunnel.sh'), 'utf8');
  assert.doesNotMatch(source, /kill -TERM|removed stale remote listener/);
});

test("a missing control socket tries bounded recovery and never unlinks a live entry", t => {
  const source = fs.readFileSync(path.join(__dirname, 'check-tunnel.sh'), 'utf8');
  assert.doesNotMatch(source, /rm -f [^\n]*app-server-control\.sock/);
  shell(t, `
mkdir -p "$STATE_DIR/.codex/remote-tunnel"
touch "$STATE_DIR/.codex/remote-tunnel/"{probe-codex-app-server,restore-control-link}.js
run_remote() { HOME="$STATE_DIR"; eval "$1"; }
timeout() { echo "$@" >> "$STATE_DIR/calls"; return 1; }
app_server_protocol_probe progress
[ "$?" = 67 ] && [ "$APP_SERVER_KIND" = socket-missing ] &&
grep -q '^5 node .*restore-control-link.js' "$STATE_DIR/calls" &&
grep -q 'preserving processes' "$LOG"
`);
});

test("manual transport repair refuses external listener ownership", t => {
  shell(t, `
listener_pid() { echo 123; }
local_tunnel_owned() { return 1; }
run_remote() { exit 80; }
kickstart_tunnel() { exit 81; }
if rebuild_tunnel_now; then exit 82; fi
`);
});

test("transport restart refuses active or unknown tasks", t => {
  for (const state of ['active', 'unknown']) shell(t, `
app_server_protocol_probe() { APP_SERVER_RESULT='{"state":"${state}"}'; return 0; }
if kickstart_tunnel; then exit 80; fi
`);
  shell(t, `
app_server_protocol_probe() { return 1; }
if kickstart_tunnel; then exit 80; fi
`);
});

test("automatic repair never signals a remote forwarding sshd", () => {
  const source = fs.readFileSync(path.join(__dirname, 'check-tunnel.sh'), 'utf8');
  assert.doesNotMatch(source, /run_remote "kill -TERM \$pid(?:_before)?"/);
});
