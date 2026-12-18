import { randomBytes } from 'node:crypto';
import { allowsPluginOrigin, HttpError } from './config.js';
import { validIdentifier } from './sessions.js';

async function json(request) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    throw new HttpError(415, 'Send JSON for this action.');
  }
  if (!request.body) throw new HttpError(400, 'The request body is missing.');
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    let done = false;
    while (!done) {
      // eslint-disable-next-line no-await-in-loop -- Bound streaming input before parsing.
      const part = await reader.read();
      done = part.done;
      if (!done) {
        size += part.value.byteLength;
        if (size > 1024 * 1024) {
          // eslint-disable-next-line no-await-in-loop -- Stop reading an oversized request.
          await reader.cancel();
          throw new HttpError(413, 'Request exceeds 1 MiB.');
        }
        chunks.push(part.value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const value = JSON.parse(await new Blob(chunks).text());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid object.');
    return value;
  } catch {
    throw new HttpError(400, 'Send a valid JSON object.');
  }
}

export function responseHeaders(request, config) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  });
  if (new URL(request.url).origin !== config.publicOrigin) throw new HttpError(403, 'Untrusted Worker host.');
  const pluginOrigin = request.headers.get('origin');
  if (pluginOrigin) {
    if (!allowsPluginOrigin(config, pluginOrigin)) throw new HttpError(403, 'Untrusted plugin origin.');
    headers.set('Access-Control-Allow-Origin', pluginOrigin);
    headers.set('Vary', 'Origin');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    headers.set('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS');
  }
  return headers;
}

function send(headers, value, status = 200) {
  headers.set('Content-Type', 'application/json');
  return new Response(JSON.stringify(value), { status, headers });
}

export function failure(error, headers = new Headers()) {
  const authentication = error.code === 401 || error.code === 403 || error.name === 'UnauthorizedError';
  let status = authentication ? 401 : 502;
  let message = authentication ? 'Jira authorization expired. Connect Jira again.'
    : 'Jira could not complete the request. Check Worker configuration and Atlassian permissions.';
  if (error instanceof HttpError) {
    status = error.status;
    message = error.message;
  }
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  console.error('Jira Worker request failed', { type: error.name, status });
  return send(headers, { error: message }, status);
}

function cookie(config, id, age = 600) {
  return `${config.cookieName}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${config.publicOrigin.startsWith('https:') ? '; Secure' : ''}`;
}

function pendingCookie(request, name) {
  const values = (request.headers.get('cookie') || '').split(';').map((item) => item.trim());
  const id = values.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!validIdentifier(id)) throw new HttpError(400, 'Sign-in cookie is missing. Allow cookies in the sign-in window and connect again.');
  return id;
}

export function createHandler(config, service) {
  const limits = new Map();
  return async (request) => {
    let headers;
    try {
      headers = responseHeaders(request, config);
      const url = new URL(request.url);
      const pluginOrigin = request.headers.get('origin');
      if (request.method === 'OPTIONS') {
        if (!pluginOrigin) throw new HttpError(403, 'A plugin origin is required.');
        return new Response(null, { status: 204, headers });
      }
      if (request.method === 'GET' && url.pathname === '/health') {
        return send(headers, { ok: true, verification: service.verificationStatus() });
      }
      const now = Date.now();
      for (const [key, value] of limits) {
        if (value.expiresAt <= now) limits.delete(key);
      }
      const connecting = url.pathname === '/connect';
      const limitKey = `${request.headers.get('CF-Connecting-IP')}:${connecting ? 'connect' : 'api'}`;
      const limit = limits.get(limitKey) || { count: 0, expiresAt: now + 60000 };
      limit.count += 1;
      limits.set(limitKey, limit);
      if (limit.count > (connecting ? 10 : 120)) throw new HttpError(429, 'Too many requests. Wait before retrying.');
      if (request.method === 'GET' && connecting) {
        const result = await service.begin(
          url.searchParams.get('origin'),
          url.searchParams.get('state'),
          url.searchParams.get('challenge'),
        );
        headers.set('Location', result.authorizationUrl);
        headers.set('Set-Cookie', cookie(config, result.id));
        return new Response(null, { status: 302, headers });
      }
      if (request.method === 'GET' && url.pathname === '/oauth/callback') {
        await service.complete(pendingCookie(request, config.cookieName), url.searchParams);
        const nonce = randomBytes(16).toString('base64');
        headers.set('Content-Type', 'text/html; charset=utf-8');
        headers.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`);
        headers.set('Set-Cookie', cookie(config, '', 0));
        return new Response(`<!doctype html><meta charset="utf-8"><title>Jira connected</title><p>Jira connected. Return to the plugin. You can close this window.</p><script nonce="${nonce}">window.close();</script>`, { headers });
      }
      if (!pluginOrigin) throw new HttpError(403, 'A plugin origin is required.');
      if (request.method === 'POST' && url.pathname === '/result') {
        const input = await json(request);
        return send(headers, await service.result(pluginOrigin, input.state, input.verifier));
      }
      const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization') || '');
      if (!match) throw new HttpError(401, 'Connect Jira before running this action.');
      const [, id] = match;
      if (request.method === 'POST' && url.pathname === '/verify') {
        const input = await json(request);
        return send(headers, await service.verify(id, pluginOrigin, { ...input, kind: 'verification' }, request.signal));
      }
      if (request.method === 'POST' && url.pathname === '/site-audit') {
        const input = await json(request);
        return send(headers, await service.verify(id, pluginOrigin, { ...input, kind: 'site-audit' }, request.signal));
      }
      if (request.method === 'POST' && url.pathname === '/verify/cancel') {
        const input = await json(request);
        return send(headers, await service.cancelVerification(id, pluginOrigin, input.requestId));
      }
      if (request.method === 'POST' && url.pathname === '/rpc') {
        return send(headers, await service.rpc(id, pluginOrigin, await json(request)));
      }
      if (request.method === 'POST' && url.pathname === '/acknowledge') {
        const input = await json(request);
        return send(headers, await service.acknowledge(id, pluginOrigin, input.key));
      }
      if (request.method === 'DELETE' && url.pathname === '/session') {
        return send(headers, await service.disconnect(id, pluginOrigin));
      }
      throw new HttpError(404, 'Unknown Jira Worker endpoint.');
    } catch (error) {
      return failure(error, headers);
    }
  };
}
