import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtemp, readFile, readdir, rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, Response as RuntimeResponse, convertV4MiniflareOptions } from 'miniflare';

const publicOrigin = 'https://acgen-jira.example.com';
const pluginOrigin = 'https://main--ac-align-plugin--vjyramesh.preview.da.live';
const issuer = 'https://auth.atlassian.com';
const reply = (value, status = 200) => new RuntimeResponse(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});

test('Workers runtime completes OAuth, persists encrypted sessions across restarts, and retains write locks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'acgen-worker-runtime-'));
  let runtime;
  t.after(async () => {
    if (runtime) await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  let challenge;
  let writes = 0;
  let failWrite = true;
  const calls = [];
  const outboundService = async (request) => {
    const url = new URL(request.url);
    calls.push(url.pathname);
    if (url.hostname === 'mcp.atlassian.com' && url.pathname.includes('oauth-protected-resource')) {
      return reply({ resource: 'https://mcp.atlassian.com', authorization_servers: [issuer] });
    }
    if (url.hostname === 'auth.atlassian.com' && url.pathname.includes('oauth-authorization-server')) {
      return reply({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.href === `${issuer}/register`) {
      const registration = await request.json();
      assert.deepEqual(registration.redirect_uris, [`${publicOrigin}/oauth/callback`]);
      return reply({ ...registration, client_id: 'runtime-client' });
    }
    if (url.href === `${issuer}/oauth/token`) {
      const body = new URLSearchParams(await request.text());
      assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), challenge);
      return reply({
        access_token: 'runtime-private-token',
        refresh_token: 'runtime-private-refresh',
        token_type: 'Bearer',
        expires_in: 3600,
      });
    }
    if (url.hostname === 'mcp.atlassian.com' && url.pathname === '/v2/mcp') {
      if (request.method !== 'POST') return new RuntimeResponse(null, { status: 405 });
      assert.equal(request.headers.get('authorization'), 'Bearer runtime-private-token');
      const body = await request.json();
      if (body.id === undefined) return new RuntimeResponse(null, { status: 204 });
      let result;
      if (body.method === 'initialize') {
        result = {
          protocolVersion: body.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'runtime-fixture', version: '1.0.0' },
        };
      } else if (body.method === 'tools/list') {
        result = {
          tools: [{
            name: 'getJiraIssue',
            inputSchema: { type: 'object', properties: { cloudId: { type: 'string' } } },
            outputSchema: {
              type: 'object',
              properties: {
                data: {
                  type: 'object', properties: { key: { type: 'string' } }, required: ['key'],
                },
              },
              required: ['data'],
            },
          }],
        };
      } else if (body.method === 'tools/call') {
        let value;
        if (body.params.name === 'getAccessibleAtlassianResources') {
          value = { resources: [{ cloudId: 'target-cloud', url: 'https://vjyramesh.atlassian.net' }] };
        } else if (body.params.name === 'getJiraIssue') {
          value = { key: 'WEB-1' };
        } else if (body.params.name === 'editJiraIssue') {
          writes += 1;
          if (failWrite) return reply({ error: 'private-upstream-details' }, 503);
          value = { success: true };
        } else {
          throw new Error('Unexpected mocked Jira tool.');
        }
        result = {
          structuredContent: { data: value },
          content: [{ type: 'text', text: JSON.stringify({ data: value }) }],
        };
      } else {
        throw new Error('Unexpected mocked MCP method.');
      }
      return reply({ jsonrpc: '2.0', id: body.id, result });
    }
    throw new Error(`Unexpected outbound request: ${url.origin}${url.pathname}`);
  };
  const options = convertV4MiniflareOptions({
    name: 'acgen-worker-test',
    modules: true,
    scriptPath: fileURLToPath(new URL('../.worker-build/index.js', import.meta.url)),
    compatibilityDate: '2026-12-08',
    compatibilityFlags: ['nodejs_compat'],
    durableObjects: { JIRA_SESSIONS: { className: 'JiraSessions', useSQLite: true } },
    resourcePersistencePath: directory,
    bindings: {
      PUBLIC_ORIGIN: publicOrigin,
      PLUGIN_ORIGINS: 'https://da.live',
      PLUGIN_AEM_PROJECT: 'ac-align-plugin--vjyramesh',
      ALLOW_LOCAL_PLUGIN_ORIGINS: 'true',
      JIRA_SITE: 'https://vjyramesh.atlassian.net',
      SESSION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    },
    outboundService,
  });
  runtime = new Miniflare(options);
  const fetch = (path, init) => runtime.dispatchFetch(`${publicOrigin}${path}`, init);
  assert.equal((await fetch('/health')).status, 200);
  const denied = await fetch('/rpc', { method: 'OPTIONS', headers: { Origin: 'https://untrusted.example' } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.has('access-control-allow-origin'), false);
  const state = 'a'.repeat(64);
  const verifier = 'b'.repeat(64);
  const query = new URLSearchParams({
    origin: pluginOrigin,
    state,
    challenge: createHash('sha256').update(verifier).digest('hex'),
  });
  const connect = await fetch(`/connect?${query}`, { redirect: 'manual' });
  assert.equal(connect.status, 302);
  const authorization = new URL(connect.headers.get('location'));
  const oauthState = authorization.searchParams.get('state');
  challenge = authorization.searchParams.get('code_challenge');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  const cookie = connect.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^__Host-acgen-jira-oauth=/);
  const callbackQuery = new URLSearchParams({ state: oauthState, iss: issuer, code: 'runtime-code' });
  const callback = await fetch(`/oauth/callback?${callbackQuery}`, { headers: { Cookie: cookie } });
  assert.equal(callback.status, 200);
  assert.equal((await callback.text()).includes('runtime-private'), false);
  const resultHeaders = { Origin: pluginOrigin, 'Content-Type': 'application/json' };
  const delivery = await fetch('/result', {
    method: 'POST', headers: resultHeaders, body: JSON.stringify({ state, verifier }),
  });
  const access = await delivery.json();
  assert.equal(access.status, 'connected');
  assert.match(access.session, /^[a-f0-9]{64}$/);
  const headers = { ...resultHeaders, Authorization: `Bearer ${access.session}` };
  const branchOrigin = 'https://feature--ac-align-plugin--vjyramesh.aem.page';
  const branchPreflight = await fetch('/rpc', { method: 'OPTIONS', headers: { Origin: branchOrigin } });
  assert.equal(branchPreflight.status, 204);
  assert.equal(branchPreflight.headers.get('access-control-allow-origin'), branchOrigin);
  const crossOrigin = await fetch('/rpc', {
    method: 'POST',
    headers: { ...headers, Origin: branchOrigin },
    body: JSON.stringify({ method: 'tools/list' }),
  });
  assert.equal(crossOrigin.status, 401);
  assert.equal(crossOrigin.headers.get('access-control-allow-origin'), branchOrigin);
  const call = (params) => fetch('/rpc', { method: 'POST', headers, body: JSON.stringify(params) });
  const catalog = await call({ method: 'tools/list' });
  assert.equal(catalog.status, 200);
  assert.equal((await catalog.json()).tools[0].name, 'getJiraIssue');
  const update = {
    method: 'tools/call',
    params: {
      name: 'editJiraIssue',
      arguments: { cloudId: 'target-cloud', issueIdOrKey: 'WEB-1', fields: { summary: 'Updated' } },
    },
  };
  const failed = await call(update);
  assert.equal(failed.status, 502);
  assert.equal((await failed.text()).includes('private-upstream-details'), false);
  assert.equal(writes, 1);
  await runtime.dispose();
  runtime = undefined;
  const persistedFiles = await readdir(directory, { recursive: true, withFileTypes: true });
  const persistedContents = await Promise.all(persistedFiles
    .filter((file) => file.isFile())
    .map((file) => readFile(join(file.parentPath, file.name))));
  persistedContents.forEach((contents) => {
    assert.equal(contents.includes('runtime-private'), false, 'OAuth tokens must not persist as plaintext.');
  });
  runtime = new Miniflare(options);
  const locked = await call(update);
  assert.equal(locked.status, 409);
  assert.equal(writes, 1);
  const acknowledgement = await fetch('/acknowledge', {
    method: 'POST', headers, body: JSON.stringify({ key: 'WEB-1' }),
  });
  assert.equal(acknowledgement.status, 200);
  failWrite = false;
  const concurrent = await Promise.all([call(update), call(update)]);
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 409]);
  assert.equal(writes, 2);
  const disconnected = await fetch('/session', { method: 'DELETE', headers });
  assert.equal(disconnected.status, 200);
  const expired = await call({ method: 'tools/list' });
  assert.equal(expired.status, 401);
  assert.ok(calls.includes('/register'));
  assert.ok(calls.includes('/oauth/token'));
});
