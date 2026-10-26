import { Server } from 'proxy-chain';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { GatewayPolicy, loadConfig } from './gateway-policy.mjs';

export async function startBridge({
  port = Number(process.env.CODEX_HTTP_PROXY_PORT || 8080),
  socksPort = Number(process.env.CODEX_SOCKS_PORT || 1080),
  heartbeatMs = 45000, input = process.stdin,
  prepareRequest,
} = {}) {
  const server = new Server({
    host: '127.0.0.1', port, verbose: false,
    prepareRequestFunction: prepareRequest || (() => ({ upstreamProxyUrl: `socks5h://127.0.0.1:${socksPort}` })),
  });
  let lastHeartbeat = Date.now();
  let closing;
  let timer;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const heartbeat = () => { lastHeartbeat = Date.now(); };
  const eof = () => { void close('controller-disconnected'); };
  const signal = () => { void close('shutdown'); };
  const close = (reason) => {
    if (closing) return closing;
    clearInterval(timer);
    input.off('data', heartbeat);
    input.off('end', eof);
    input.off('error', eof);
    input.pause();
    for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(name, signal);
    closing = server.close(true).then(() => resolveDone(reason));
    return closing;
  };
  await server.listen();
  input.on('data', heartbeat);
  input.once('end', eof);
  input.once('error', eof);
  input.resume();
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, signal);
  // A severed SSH session must not leave a listener blocking its replacement.
  timer = setInterval(() => {
    if (Date.now() - lastHeartbeat > heartbeatMs) void close('heartbeat-expired');
  }, Math.min(5000, heartbeatMs / 3));
  if (input.readableEnded || input.destroyed) void close('controller-disconnected');
  return { server, close, done };
}

export async function waitForBridge({
  input = process.stdin, heartbeatMs = 45000, retryMs = 30000,
  onStandby = () => {}, ...options
} = {}) {
  let lastHeartbeat = Date.now();
  let stopped = false;
  let wake;
  let bridge;
  const heartbeat = () => { lastHeartbeat = Date.now(); };
  const stop = () => { stopped = true; wake?.(); };
  input.on('data', heartbeat);
  input.once('end', stop);
  input.once('error', stop);
  input.resume();
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, stop);
  const watchdog = setInterval(() => {
    if (Date.now() - lastHeartbeat > heartbeatMs) stop();
  }, Math.min(5000, heartbeatMs / 3));
  let announced = false;
  try {
    if (input.readableEnded || input.destroyed) stopped = true;
    while (!stopped) {
      try {
        bridge = await startBridge({ input, heartbeatMs, ...options });
        return bridge;
      } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error;
        if (!announced) { onStandby(); announced = true; }
        if (stopped) break;
        await new Promise(resolve => {
          const timer = setTimeout(resolve, retryMs);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
      }
    }
    return null;
  } finally {
    clearInterval(watchdog);
    input.off('data', heartbeat);
    input.off('end', stop);
    input.off('error', stop);
    if (!bridge) input.pause();
    for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(name, stop);
  }
}

export async function waitForController({ input = process.stdin, heartbeatMs = 45000 } = {}) {
  let lastHeartbeat = Date.now();
  let stop;
  const heartbeat = () => { lastHeartbeat = Date.now(); };
  const done = new Promise(resolve => { stop = resolve; });
  input.on('data', heartbeat);
  input.once('end', stop);
  input.once('error', stop);
  input.resume();
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, stop);
  const timer = setInterval(() => {
    if (Date.now() - lastHeartbeat > heartbeatMs) stop();
  }, Math.min(5000, heartbeatMs / 3));
  try {
    if (input.readableEnded || input.destroyed) stop();
    await done;
  } finally {
    clearInterval(timer);
    input.off('data', heartbeat);
    input.off('end', stop);
    input.off('error', stop);
    input.pause();
    for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(name, stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let policy;
  try {
    const configFile = process.env.CODEX_GATEWAY_CONFIG || path.join(process.env.HOME, '.codex/remote-tunnel/gateway.json');
    const owner = process.argv.includes('--gateway-owner');
    if (fs.existsSync(configFile) && !owner) {
      console.log('HTTP bridge controller standby: managed gateway owns the listener');
      await waitForController();
    } else {
      if (owner) {
        policy = new GatewayPolicy(loadConfig(configFile));
        await policy.start();
      }
      const bridge = await waitForBridge({
        ...(policy ? { port: policy.config.httpPort, retryMs: 1000, prepareRequest: options => policy.prepare(options) } : {}),
        onStandby: () => console.log('HTTP bridge standby: preserving existing listener'),
      });
      if (bridge) {
        console.log(`HTTP bridge listening on loopback port ${bridge.server.port}`);
        console.log(`HTTP bridge stopped: ${await bridge.done}`);
      } else console.log('HTTP bridge standby stopped: controller disconnected or heartbeat expired');
    }
  } catch (error) {
    console.error(`HTTP bridge failed: ${error.code || error.name}`);
    process.exitCode = 1;
  } finally { policy?.stop(); }
}
