import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { startBridge, waitForBridge } from './http-bridge.mjs';

test('binds loopback only, closes on controller EOF, and releases the port', async () => {
  const input = new PassThrough();
  const bridge = await startBridge({ port: 0, input });
  const address = bridge.server.server.address();
  assert.equal(address.address, '127.0.0.1');
  input.end();
  assert.equal(await bridge.done, 'controller-disconnected');
  const replacement = net.createServer();
  await new Promise((resolve, reject) => replacement.once('error', reject).listen(address.port, '127.0.0.1', resolve));
  await new Promise(resolve => replacement.close(resolve));
});

test('lost heartbeat closes the bridge', async () => {
  const bridge = await startBridge({ port: 0, heartbeatMs: 90, input: new PassThrough() });
  assert.equal(await bridge.done, 'heartbeat-expired');
});

test('heartbeat keeps bridge alive until explicit shutdown', async () => {
  const input = new PassThrough();
  const bridge = await startBridge({ port: 0, heartbeatMs: 300, input });
  const timer = setInterval(() => input.write('\n'), 30);
  try {
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.ok(bridge.server.server.listening);
  } finally {
    clearInterval(timer);
    await bridge.close('test-shutdown');
  }
  assert.equal(await bridge.done, 'test-shutdown');
});

test('occupied port waits without stopping its owner and takes over after release', async () => {
  const existing = net.createServer();
  await new Promise(resolve => existing.listen(0, '127.0.0.1', resolve));
  const port = existing.address().port;
  const input = new PassThrough();
  let standby = 0;
  const pending = waitForBridge({ port, input, retryMs: 20, onStandby: () => standby++ });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(existing.listening, true);
  assert.equal(standby, 1);
  await new Promise(resolve => existing.close(resolve));
  const replacement = await pending;
  assert.equal(replacement.server.port, port);
  await replacement.close('test-shutdown');
});

test('standby exits promptly on controller EOF and leaves existing listener alone', async () => {
  const existing = net.createServer();
  await new Promise(resolve => existing.listen(0, '127.0.0.1', resolve));
  const input = new PassThrough();
  const pending = waitForBridge({ port: existing.address().port, input, retryMs: 60000 });
  await new Promise(resolve => setTimeout(resolve, 20));
  input.end();
  assert.equal(await pending, null);
  assert.equal(existing.listening, true);
  await new Promise(resolve => existing.close(resolve));
});

test('standby heartbeat expiry never stops an existing listener', async () => {
  const existing = net.createServer();
  await new Promise(resolve => existing.listen(0, '127.0.0.1', resolve));
  const pending = waitForBridge({
    port: existing.address().port, input: new PassThrough(), heartbeatMs: 90, retryMs: 60000,
  });
  assert.equal(await pending, null);
  assert.equal(existing.listening, true);
  await new Promise(resolve => existing.close(resolve));
});
