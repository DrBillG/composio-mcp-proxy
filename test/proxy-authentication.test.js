'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFileSync } = require('node:child_process');

const repoRoot = path.join(__dirname, '..');
const projectKey = 'placeholder-project-key';

const recorded = [];
let upstream;
let proxy;
let listenSockets = [];
let tmpDir;

function redact(text) {
  return String(text || '').split(projectKey).join('[project-key]');
}

function decodeAddress(hex) {
  if (hex.length === 8) {
    const bytes = Buffer.from(hex, 'hex');
    return [bytes[3], bytes[2], bytes[1], bytes[0]].join('.');
  }
  if (/^0+$/.test(hex)) {
    return '::';
  }
  return hex;
}

function listenSocketsFor(pid) {
  const inodes = new Set();
  let fds = [];
  try {
    fds = fs.readdirSync(`/proc/${pid}/fd`);
  } catch {
    return [];
  }
  for (const fd of fds) {
    try {
      const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match) {
        inodes.add(match[1]);
      }
    } catch {
      // The fd can close while we read the directory.
    }
  }

  const sockets = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.trim().split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts[3] !== '0A' || !inodes.has(parts[9])) {
        continue;
      }
      const [address, port] = parts[1].split(':');
      sockets.push({
        address: decodeAddress(address),
        port: Number.parseInt(port, 16),
      });
    }
  }
  return sockets;
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForListen(pid) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (proxy.exitCode !== null) {
      throw new Error(`proxy exited ${proxy.exitCode}: ${redact(proxy.stderrText)}`);
    }
    const sockets = listenSocketsFor(pid);
    if (sockets.length > 0) {
      return sockets;
    }
    await delay(50);
  }
  throw new Error(`proxy did not listen: ${redact(proxy.stderrText)}`);
}

function nonLoopbackAddress() {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        return entry.address;
      }
    }
  }
  return null;
}

function rawRequest({ host, port, method, path: requestPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

function usesProjectKey(rows) {
  return rows.filter((row) => {
    const value = row.headers['x-api-key'];
    const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
    return values.includes(projectKey);
  });
}

function forwardedSummary(rows) {
  return rows
    .map((row) => `${row.method} ${row.url} body=${row.body || '<empty>'}`)
    .join('; ');
}

async function send(options) {
  const start = recorded.length;
  let response;
  try {
    response = await rawRequest(options);
  } catch (error) {
    if (error.code === 'ECONNREFUSED' || error.code === 'EHOSTUNREACH' || error.code === 'ENETUNREACH') {
      return { unreachable: true, forwarded: [] };
    }
    throw error;
  }
  const forwarded = recorded.slice(start);
  if (response.body === '{"accepted":true}' && forwarded.length === 0) {
    assert.fail('the stand-in upstream answered but the request was not recorded');
  }
  return { response, forwarded, unreachable: false };
}

function assertProjectKeyUnused(result) {
  const leaked = usesProjectKey(result.forwarded);
  const bound = listenSockets.map((socket) => socket.address).join(',');
  assert.equal(
    leaked.length,
    0,
    `unauthenticated caller caused the project API key to authorize an upstream call while the proxy listened on ${bound} (${forwardedSummary(leaked)})`,
  );
}

describe('composio proxy authentication', { concurrency: false }, () => {
  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'composio-proxy-'));
    const keyPath = path.join(tmpDir, 'key.pem');
    const certPath = path.join(tmpDir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', keyPath,
      '-out', certPath,
      '-days', '1',
      '-nodes',
      '-subj', '/CN=localhost',
    ], { stdio: 'ignore' });

    upstream = https.createServer({
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    }, (req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        recorded.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"accepted":true}');
      });
    });
    await new Promise((resolve) => {
      upstream.listen(0, '127.0.0.1', resolve);
    });

    proxy = spawn(process.execPath, [
      '--require', path.join(repoRoot, 'test/support/capture-upstream.js'),
      path.join(repoRoot, 'index.js'),
    ], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        UPSTREAM_PORT: String(upstream.address().port),
        COMPOSIO_API_KEY: projectKey,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proxy.stderrText = '';
    proxy.stdoutText = '';
    proxy.stdout.on('data', (chunk) => {
      proxy.stdoutText += chunk;
    });
    proxy.stderr.on('data', (chunk) => {
      proxy.stderrText += chunk;
    });

    listenSockets = await waitForListen(proxy.pid);
  });

  after(async () => {
    if (proxy && proxy.exitCode === null) {
      proxy.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => proxy.once('exit', resolve)),
        delay(1000).then(() => {
          if (proxy.exitCode === null) {
            proxy.kill('SIGKILL');
          }
        }),
      ]);
    }
    if (upstream) {
      await new Promise((resolve) => upstream.close(resolve));
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not let an unauthenticated client list connected accounts with the project key', async () => {
    const result = await send({
      host: '127.0.0.1',
      port: listenSockets[0].port,
      method: 'GET',
      path: '/api/v3.1/connected_accounts',
    });
    assert.equal(result.unreachable, false, 'the proxy did not accept a connection');
    assertProjectKeyUnused(result);
  });

  it('does not let an unauthenticated client execute a tool with the project key', async () => {
    const result = await send({
      host: '127.0.0.1',
      port: listenSockets[0].port,
      method: 'POST',
      path: '/api/v3.1/tools/execute/TEST_TOOL',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectedAccountId: 'account-under-test',
        arguments: { example: true },
      }),
    });
    assert.equal(result.unreachable, false, 'the proxy did not accept a connection');
    assertProjectKeyUnused(result);
  });

  it('does not let an unauthenticated client change or delete a connected account with the project key', async () => {
    const accountPath = '/api/v3.1/connected_accounts/account-under-test';
    const update = await send({
      host: '127.0.0.1',
      port: listenSockets[0].port,
      method: 'PATCH',
      path: accountPath,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    const removal = await send({
      host: '127.0.0.1',
      port: listenSockets[0].port,
      method: 'DELETE',
      path: accountPath,
    });
    assert.equal(update.unreachable, false, 'the proxy did not accept the change');
    assert.equal(removal.unreachable, false, 'the proxy did not accept the delete');
    const leaked = [...usesProjectKey(update.forwarded), ...usesProjectKey(removal.forwarded)];
    const bound = listenSockets.map((socket) => socket.address).join(',');
    assert.equal(
      leaked.length,
      0,
      `unauthenticated caller caused the project API key to authorize an upstream call while the proxy listened on ${bound} (${forwardedSummary(leaked)})`,
    );
  });

  it('does not let an unauthenticated client on a non-loopback address use the project key', async () => {
    const host = nonLoopbackAddress();
    assert.ok(host, 'this environment has no non-loopback IPv4 address to connect to');
    const result = await send({
      host,
      port: listenSockets[0].port,
      method: 'GET',
      path: '/api/v3.1/connected_accounts',
      headers: { 'x-test-entry': 'non-loopback' },
    });
    if (result.unreachable) {
      const bound = listenSockets.map((socket) => `${socket.address}:${socket.port}`).join(',');
      assert.ok(
        listenSockets.every((socket) => socket.address === '127.0.0.1' || socket.address === '::1'),
        `connection to ${host} was refused, but the proxy is listening on ${bound}`,
      );
      return;
    }
    assertProjectKeyUnused(result);
  });
});
