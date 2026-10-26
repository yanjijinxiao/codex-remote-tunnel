import fs from 'node:fs';
import https from 'node:https';
import { RequestError } from 'proxy-chain';
import { SocksProxyAgent } from 'socks-proxy-agent';

function integer(value, minimum, maximum, name) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid ${name}`);
  return value;
}

export function validateConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid gateway configuration');
  const port = integer(value.httpPort, 1, 65535, 'HTTP port');
  if (typeof value.allowFallback !== 'boolean') throw new Error('allowFallback must be explicit');
  if (!Array.isArray(value.backends) || !value.backends.length) throw new Error('Missing backends');
  const ids = new Set();
  const ports = new Set();
  const backends = value.backends.map(item => {
    if (!item || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(item.id) || typeof item.id !== 'string') throw new Error('Invalid backend ID');
    const socksPort = integer(item.socksPort, 1, 65535, 'SOCKS port');
    if (ids.has(item.id) || ports.has(socksPort)) throw new Error('Backends must have distinct IDs and ports');
    if (typeof item.enabled !== 'boolean') throw new Error('Backend enabled state must be explicit');
    ids.add(item.id); ports.add(socksPort);
    return { id: item.id, socksPort, enabled: item.enabled, url: `socks5h://127.0.0.1:${socksPort}` };
  });
  if (!backends.some(item => item.id === value.primary && item.enabled)) throw new Error('Primary backend must be enabled');
  const healthUrl = new URL(value.healthUrl);
  if (healthUrl.protocol !== 'https:' || healthUrl.username || healthUrl.password || healthUrl.hash) throw new Error('Health probe must use verified HTTPS without credentials');
  if (value.caFile !== undefined && typeof value.caFile !== 'string') throw new Error('Invalid CA file');
  return {
    httpPort: port, primary: value.primary, allowFallback: value.allowFallback, backends,
    healthUrl: healthUrl.href, caFile: value.caFile,
    intervalMs: integer(value.intervalMs ?? 15000, 1000, 60000, 'probe interval'),
    timeoutMs: integer(value.timeoutMs ?? 8000, 100, 30000, 'probe timeout'),
  };
}

export function loadConfig(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o022)) throw new Error('Gateway configuration must be a private owner-controlled regular file');
  return validateConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export async function probeBackend(backend, config) {
  const caFile = config.caFile || process.env.SSL_CERT_FILE;
  const ca = caFile ? fs.readFileSync(caFile) : undefined;
  const agent = new SocksProxyAgent(backend.url, { timeout: config.timeoutMs });
  return new Promise(resolve => {
    let timer;
    let request;
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      agent.destroy();
      resolve(result);
    };
    request = https.get(config.healthUrl, { agent, ca, rejectUnauthorized: true }, response => {
      const json = /^application\/json\b/i.test(response.headers['content-type'] || '');
      finish({ healthy: [200, 401].includes(response.statusCode) && json, status: response.statusCode });
    });
    request.on('error', () => finish({ healthy: false }));
    timer = setTimeout(() => finish({ healthy: false }), config.timeoutMs);
  });
}

export class GatewayPolicy {
  constructor(config, { probe = probeBackend, now = Date.now } = {}) {
    this.config = config;
    this.probe = probe;
    this.now = now;
    this.health = new Map();
    this.pending = null;
    this.timer = null;
  }

  eligible() {
    return this.config.backends.filter(item => item.enabled && (item.id === this.config.primary || this.config.allowFallback))
      .sort((a, b) => Number(b.id === this.config.primary) - Number(a.id === this.config.primary));
  }

  refresh() {
    if (this.pending) return this.pending;
    this.pending = Promise.all(this.eligible().map(async item => {
      let result;
      try { result = await this.probe(item, this.config); } catch { result = { healthy: false }; }
      this.health.set(item.id, { healthy: result.healthy === true, checkedAt: this.now(), status: result.status ?? null });
    })).finally(() => { this.pending = null; });
    return this.pending;
  }

  async start() {
    await this.refresh();
    this.timer = setInterval(() => { void this.refresh(); }, this.config.intervalMs);
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  selected() {
    return this.eligible().find(item => {
      const state = this.health.get(item.id);
      const age = state ? this.now() - state.checkedAt : -1;
      return state?.healthy && age >= 0 && age <= this.config.intervalMs * 3;
    });
  }

  status() {
    return { primary: this.config.primary, allowFallback: this.config.allowFallback,
      selected: this.selected()?.id ?? null,
      backends: this.config.backends.map(item => ({ id: item.id, socksPort: item.socksPort,
        eligible: this.eligible().some(candidate => candidate.id === item.id),
        ...(this.health.get(item.id) || { healthy: false, checkedAt: null, status: null }) })) };
  }

  prepare({ request }) {
    if (request.method === 'GET' && request.url === 'http://gateway.invalid/status') {
      return { customResponseFunction: () => ({ statusCode: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        body: JSON.stringify(this.status()) }) };
    }
    const backend = this.selected();
    if (!backend) throw new RequestError('No healthy permitted proxy backend', 503);
    return { upstreamProxyUrl: backend.url };
  }
}
