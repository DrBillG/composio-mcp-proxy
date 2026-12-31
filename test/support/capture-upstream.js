'use strict';

// Test preload. Rewrites the proxy's outbound request onto the local stand-in
// before Node opens a socket, so the real proxy code still builds the request
// and a test can observe it. Requests aimed at any other host are refused.

const https = require('https');

const upstreamPort = process.env.UPSTREAM_PORT;
const originalRequest = https.request;

function bareHost(value) {
  return String(value || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
}

function rewriteOptions(options) {
  const host = bareHost(options.hostname || options.host);
  if (host !== 'backend.composio.dev') {
    const error = new Error('refusing unexpected proxy target');
    error.code = 'ENOTFOUND';
    throw error;
  }

  return Object.assign({}, options, {
    protocol: 'https:',
    host: '127.0.0.1',
    hostname: '127.0.0.1',
    port: Number(upstreamPort),
    servername: '127.0.0.1',
    rejectUnauthorized: false,
    checkServerIdentity() {
      return undefined;
    },
  });
}

if (upstreamPort) {
  https.request = function request(first, second, third) {
    if (typeof first === 'string' || first instanceof URL) {
      const target = new URL(first);
      const callback = typeof second === 'function' ? second : third;
      const options = typeof second === 'function' ? undefined : second;
      if (target.hostname !== 'backend.composio.dev') {
        const error = new Error('refusing unexpected proxy target');
        error.code = 'ENOTFOUND';
        throw error;
      }
      target.protocol = 'https:';
      target.hostname = '127.0.0.1';
      target.port = String(upstreamPort);
      return originalRequest.call(this, target, options, callback);
    }

    const callback = typeof second === 'function' ? second : third;
    const rewritten = rewriteOptions(first);
    return originalRequest.call(this, rewritten, callback);
  };
}
