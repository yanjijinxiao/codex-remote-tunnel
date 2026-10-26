import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { GatewayPolicy, validateConfig, loadConfig } from './gateway-policy.mjs';
import { startBridge, waitForController } from './http-bridge.mjs';

const raw = () => ({ httpPort: 8080, primary: 'workstation-a', allowFallback: false,
  healthUrl: 'https://service.example.invalid/health',
  backends: [{ id: 'workstation-a', socksPort: 1080, enabled: true },
    { id: 'workstation-b', socksPort: 1081, enabled: true }] });

test('strict primary policy never probes or routes through the other computer', async () => {
  const calls = [];
  const policy = new GatewayPolicy(validateConfig(raw()), {
    probe: async item => { calls.push(item.id); return { healthy: false }; },
  });
  await policy.refresh();
  assert.deepEqual(calls, ['workstation-a']);
  assert.equal(policy.selected(), undefined);
  assert.throws(() => policy.prepare({ request: { method: 'CONNECT', url: 'service.example.invalid:443' } }), { statusCode: 503 });
  assert.equal(policy.status().backends[1].eligible, false);
});

test('healthy primary remains the sole strict upstream', async () => {
  const policy = new GatewayPolicy(validateConfig(raw()), { probe: async () => ({ healthy: true, status: 401 }) });
  await policy.refresh();
  assert.deepEqual(policy.prepare({ request: {} }), { upstreamProxyUrl: 'socks5h://127.0.0.1:1080' });
});

test('fallback requires explicit permission, and changes only new route selections', async () => {
  const config = raw(); config.allowFallback = true;
  let primaryHealthy = true;
  const policy = new GatewayPolicy(validateConfig(config), {
    probe: async item => ({ healthy: item.id === 'workstation-b' || primaryHealthy }),
  });
  await policy.refresh();
  const previous = policy.prepare({ request: {} });
  primaryHealthy = false;
  await policy.refresh();
  assert.equal(policy.prepare({ request: {} }).upstreamProxyUrl, 'socks5h://127.0.0.1:1081');
  assert.equal(previous.upstreamProxyUrl, 'socks5h://127.0.0.1:1080');
});

test('disabled backend is never probed even when fallback is permitted', async () => {
  const config = raw(); config.allowFallback = true; config.backends[1].enabled = false;
  const calls = [];
  const policy = new GatewayPolicy(validateConfig(config), {
    probe: async item => { calls.push(item.id); throw new Error('offline'); },
  });
  await policy.refresh();
  assert.deepEqual(calls, ['workstation-a']);
  assert.equal(policy.selected(), undefined);
});

test('expired and future-dated health cannot authorize traffic', async () => {
  let now = 100000;
  const policy = new GatewayPolicy(validateConfig(raw()), { now: () => now, probe: async () => ({ healthy: true }) });
  await policy.refresh();
  now += 60000;
  assert.equal(policy.selected(), undefined);
  now = 99999;
  assert.equal(policy.selected(), undefined);
});

test('overlapping refreshes share one probe and never retry application requests', async () => {
  let calls = 0;
  let release;
  const policy = new GatewayPolicy(validateConfig(raw()), {
    probe: () => { calls++; return new Promise(resolve => { release = resolve; }); },
  });
  const first = policy.refresh();
  const second = policy.refresh();
  assert.equal(first, second);
  release({ healthy: true });
  await first;
  for (let i = 0; i < 5; i++) policy.prepare({ request: {} });
  assert.equal(calls, 1);
});

test('configuration rejects shared ports, ambiguous policy, insecure probes and disabled primary', () => {
  for (const change of [
    c => { c.backends[1].socksPort = c.backends[0].socksPort; },
    c => { c.backends[1].id = c.backends[0].id; },
    c => { delete c.allowFallback; },
    c => { c.allowFallback = 'false'; },
    c => { c.healthUrl = 'http://service.example.invalid/health'; },
    c => {
      const url = new URL(c.healthUrl);
      url.username = 'example'; url.password = 'invalid'; c.healthUrl = url.href;
    },
    c => { c.backends[0].enabled = false; },
    c => { c.httpPort = 0; },
  ]) {
    const config = raw(); change(config);
    assert.throws(() => validateConfig(config));
  }
});

test('configuration must be regular, owner-controlled, and valid JSON', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'gateway.json');
  fs.writeFileSync(file, JSON.stringify(raw()), { mode: 0o600 });
  assert.equal(loadConfig(file).primary, 'workstation-a');
  fs.symlinkSync(file, path.join(dir, 'alias'));
  assert.throws(() => loadConfig(path.join(dir, 'alias')));
  fs.chmodSync(file, 0o622);
  assert.throws(() => loadConfig(file));
});

function proxyGet(port, target) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: target }, response => {
      let body = '';
      response.setEncoding('utf8'); response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.on('error', reject);
  });
}

test('unhealthy gateway returns 503 rather than bypassing the proxy, with local status still readable', async () => {
  const policy = new GatewayPolicy(validateConfig(raw()), { probe: async () => ({ healthy: false }) });
  await policy.refresh();
  const bridge = await startBridge({ port: 0, input: new PassThrough(), prepareRequest: options => policy.prepare(options) });
  try {
    assert.equal((await proxyGet(bridge.server.port, 'http://service.example.invalid/')).status, 503);
    const response = await proxyGet(bridge.server.port, 'http://gateway.invalid/status');
    assert.equal(response.status, 200);
    const status = JSON.parse(response.body);
    assert.equal(status.allowFallback, false);
    assert.equal(status.selected, null);
    assert.equal(status.backends[1].eligible, false);
  } finally { await bridge.close('test-shutdown'); }
});

test('legacy controller standby ends on EOF and heartbeat loss without binding any port', async () => {
  const input = new PassThrough();
  const done = waitForController({ input, heartbeatMs: 100 });
  input.end(); await done;
  await waitForController({ input: new PassThrough(), heartbeatMs: 60 });
});

test('legacy CLI defers to managed gateway even when its configuration is invalid', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-controller-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'gateway.json');
  fs.writeFileSync(file, '{invalid');
  const program = fileURLToPath(new URL('./http-bridge.mjs', import.meta.url));
  const child = spawn(process.execPath, [program], { env: { ...process.env, CODEX_GATEWAY_CONFIG: file } });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = '';
  const exited = new Promise(resolve => child.once('exit', resolve));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('controller did not enter standby')), 3000);
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('controller standby')) { clearTimeout(timer); resolve(); }
    });
  });
  child.stdin.end();
  assert.equal(await exited, 0);
  assert.doesNotMatch(output, /listening on/);
});

test('gateway owner refuses missing configuration instead of falling back to a legacy upstream', () => {
  const program = fileURLToPath(new URL('./http-bridge.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [program, '--gateway-owner'], {
    env: { ...process.env, CODEX_GATEWAY_CONFIG: path.join(os.tmpdir(), 'missing-gateway-' + process.pid) },
    encoding: 'utf8', timeout: 3000,
  });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /listening on/);
});
