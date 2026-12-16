import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { allowsPluginOrigin, configuration } from '../config.js';
import { identifier, Sessions } from '../sessions.js';
import { createJiraService, OAuthProvider, validateCallback } from '../jira.js';
import { createHandler } from '../http.js';

class MemoryStorage {
  constructor() {
    this.values = new Map();
    this.alarm = null;
  }

  async get(key) { return this.values.get(key); }

  async put(key, value) { this.values.set(key, structuredClone(value)); }

  async delete(key) { this.values.delete(key); }

  async getAlarm() { return this.alarm; }

  async setAlarm(time) { this.alarm = time; }

  async deleteAlarm() { this.alarm = null; }

  async list() { return new Map(this.values); }

  async transaction(action) { return action(this); }
}

const pluginOrigin = 'http://127.0.0.1:3100';
const issuer = 'https://auth.atlassian.com';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const metadata = {
  issuer,
  code_challenge_methods_supported: ['S256'],
  authorization_response_iss_parameter_supported: true,
};

async function fixture() {
  const config = configuration({
    PUBLIC_ORIGIN: 'https://acgen-jira.example.com',
    PLUGIN_ORIGINS: pluginOrigin,
    SESSION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  });
  const storage = new MemoryStorage();
  const store = new Sessions(storage, config.encryptionKey);
  const calls = [];
  let writeFails = false;
  const client = {
    listTools: async () => ({
      tools: [
        { name: 'getAccessibleAtlassianResources' },
        { name: 'getJiraIssue' },
        { name: 'createJiraIssue' },
        { name: 'deleteJiraIssue' },
      ],
    }),
    callTool: async (request) => {
      calls.push(request);
      if (request.name === 'getAccessibleAtlassianResources') {
        return result({ data: { resources: [{ cloudId: 'target-cloud', url: config.site }] } });
      }
      if (request.name === 'getJiraIssue') return result({ key: 'WEB-1' });
      if (writeFails) throw new Error('private-provider-response-and-token');
      return result({ success: true, key: 'WEB-42' });
    },
  };
  const service = createJiraService(config, store, {
    auth: async (provider, options) => {
      if (options.authorizationCode) {
        assert.equal(provider.codeVerifier(), 'fixture-pkce-verifier');
        await provider.saveTokens({
          access_token: 'fixture-private-access-token',
          refresh_token: 'fixture-private-refresh-token',
          token_type: 'Bearer',
        });
        return 'AUTHORIZED';
      }
      assert.equal(provider.clientMetadata.token_endpoint_auth_method, 'none');
      await provider.saveDiscoveryState({ authorizationServerMetadata: metadata });
      await provider.saveCodeVerifier('fixture-pkce-verifier');
      await provider.saveClientInformation({ client_id: 'fixture-public-client' });
      provider.redirectToAuthorization(new URL(`${issuer}/authorize?state=${provider.state()}`));
      return 'REDIRECT';
    },
    withClient: async (provider, action) => {
      assert.equal(provider.tokens().access_token, 'fixture-private-access-token');
      return action(client);
    },
  });
  const state = identifier();
  const verifier = identifier();
  async function login() {
    const begun = await service.begin(pluginOrigin, state, hash(verifier));
    const pending = await store.read(begun.id);
    await service.complete(begun.id, new URLSearchParams({
      state: pending.pending.state, iss: issuer, code: 'fixture-code',
    }));
    return { begun, connected: await service.result(pluginOrigin, state, verifier) };
  }
  return {
    config,
    store,
    service,
    calls,
    state,
    verifier,
    login,
    storage,
    failWrites: () => { writeFails = true; },
  };
}

test('allows all opted-in local ports and project branches without accepting unrelated origins', () => {
  const config = configuration({
    PUBLIC_ORIGIN: 'https://acgen-jira.example.com',
    PLUGIN_ORIGINS: 'https://da.live',
    PLUGIN_AEM_PROJECT: 'ac-align-plugin--vjyramesh',
    ALLOW_LOCAL_PLUGIN_ORIGINS: 'true',
    SESSION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  });
  [
    'https://da.live',
    'http://localhost:4000',
    'http://localhost:65535',
    'https://localhost:4443',
    'http://127.0.0.1:5123',
    'http://[::1]:32000',
    'https://feature--ac-align-plugin--vjyramesh.aem.page',
    'https://main--ac-align-plugin--vjyramesh.aem.live',
    'https://main--ac-align-plugin--vjyramesh.preview.da.live',
    'https://feature--ac-align-plugin--vjyramesh.live.da.live',
  ].forEach((value) => assert.equal(allowsPluginOrigin(config, value), true, value));
  [
    'null',
    'file:///tools/acgen/index.html',
    'http://localhost.evil.example:4000',
    'http://127.0.0.1.evil.example:4000',
    'http://192.168.1.10:4000',
    'https://da.live.evil.example',
    'https://da.live/path',
    'https://feature--other-project--vjyramesh.aem.page',
    'https://feature--ac-align-plugin--other-owner.aem.page',
    'https://feature--ac-align-plugin--vjyramesh.aem.page.evil.example',
    'https://nested.feature--ac-align-plugin--vjyramesh.aem.page',
    'http://feature--ac-align-plugin--vjyramesh.aem.page',
    'https://feature--ac-align-plugin--vjyramesh.aem.page:8443',
    'https://main--other-project--vjyramesh.preview.da.live',
    'https://main--ac-align-plugin--other-owner.live.da.live',
    'https://main--ac-align-plugin--vjyramesh.preview.da.live.evil.example',
    'https://nested.main--ac-align-plugin--vjyramesh.preview.da.live',
    'http://main--ac-align-plugin--vjyramesh.preview.da.live',
    'https://main--ac-align-plugin--vjyramesh.preview.da.live:8443',
  ].forEach((value) => assert.equal(allowsPluginOrigin(config, value), false, value));
  assert.equal(allowsPluginOrigin({ ...config, allowLocalOrigins: false }, 'http://localhost:4000'), false);
  assert.equal(allowsPluginOrigin({ ...config, aemProject: '' }, 'https://main--ac-align-plugin--vjyramesh.aem.page'), false);
});

test('distinguishes rejected origins from missing or malformed sign-in parameters before storing credentials', async () => {
  const f = await fixture();
  await Promise.all([
    {
      origin: 'https://untrusted.example',
      state: f.state,
      challenge: hash(f.verifier),
      status: 403,
      error: /plugin origin is not allowed/,
    },
    {
      origin: pluginOrigin,
      challenge: hash(f.verifier),
      status: 400,
      error: /state is missing or invalid/,
    },
    {
      origin: pluginOrigin,
      state: f.state,
      status: 400,
      error: /proof is missing or invalid/,
    },
    {
      origin: pluginOrigin,
      state: f.state,
      challenge: 'invalid',
      status: 400,
      error: /proof is missing or invalid/,
    },
  ].map(async ({
    origin: value, state, challenge, status, error,
  }) => {
    await assert.rejects(f.service.begin(value, state, challenge), (failure) => {
      assert.equal(failure.status, status);
      assert.match(failure.message, error);
      return true;
    });
  }));
  assert.equal(f.storage.values.size, 0);
});

test('OAuth credentials stay encrypted, the session rotates, and result delivery requires a one-use proof', async (t) => {
  const f = await fixture(t);
  const begun = await f.service.begin(pluginOrigin, f.state, hash(f.verifier));
  assert.match(begun.authorizationUrl, /^https:\/\/auth\.atlassian\.com\/authorize/);
  const pending = await f.store.read(begun.id);
  assert.equal(pending.pending.state === f.state, false);
  await assert.rejects(f.service.result(pluginOrigin, f.state, identifier()), /proof/);
  assert.deepEqual(await f.service.result(pluginOrigin, f.state, f.verifier), { status: 'pending' });
  await f.service.complete(begun.id, new URLSearchParams({
    state: pending.pending.state, iss: issuer, code: 'fixture-code',
  }));
  const delivered = await f.service.result(pluginOrigin, f.state, f.verifier);
  assert.equal(delivered.status, 'connected');
  assert.notEqual(delivered.session, begun.id);
  assert.equal(await f.store.read(begun.id), null);
  const session = await f.store.read(delivered.session);
  assert.equal(session.tokens.refresh_token, 'fixture-private-refresh-token');
  assert.equal(session.verifier, undefined);
  const encrypted = Buffer.from((await f.storage.get(`session:${delivered.session}`)).data);
  assert.equal(encrypted.includes(Buffer.from('fixture-private-access-token')), false);
  assert.equal(JSON.stringify(delivered).includes('fixture-private'), false);
  assert.deepEqual(await f.service.result(pluginOrigin, f.state, f.verifier), { status: 'pending' });
  await f.service.disconnect(delivered.session, pluginOrigin);
  assert.equal(await f.store.read(delivered.session), null);
  await assert.rejects(f.service.rpc(delivered.session, pluginOrigin, { method: 'tools/list' }), /expired/);
});

test('rejects callback state/issuer/replay, untrusted redirects, and missing PKCE', async (t) => {
  const f = await fixture(t);
  const begun = await f.service.begin(pluginOrigin, f.state, hash(f.verifier));
  const pending = await f.store.read(begun.id);
  assert.throws(() => validateCallback(pending, identifier(), issuer), /state does not match/);
  assert.throws(() => validateCallback(pending, pending.pending.state, null), /issuer/);
  assert.throws(() => validateCallback(pending, pending.pending.state, 'https://untrusted.example'), /issuer/);
  const oauth = new OAuthProvider(f.config, f.store, begun.id, pending, true);
  assert.throws(() => oauth.redirectToAuthorization(new URL('https://atlassian.com.untrusted.example')), /Untrusted/);
  await assert.rejects(oauth.saveDiscoveryState({
    authorizationServerMetadata: { issuer, code_challenge_methods_supported: ['plain'] },
  }), /PKCE/);
  const query = new URLSearchParams({ state: pending.pending.state, iss: issuer, code: 'fixture-code' });
  await f.service.complete(begun.id, query);
  await assert.rejects(f.service.complete(begun.id, query), /missing/);
  await assert.rejects(f.service.begin('https://untrusted.example', identifier(), hash(identifier())), /plugin origin is not allowed/);
});

test('real MCP SDK discovers OAuth, registers a client, and exchanges an S256 proof without exposing tokens', async (t) => {
  const f = await fixture(t);
  let challenge;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    requests.push(url.pathname);
    let response;
    if (url.pathname.includes('oauth-protected-resource')) {
      response = {
        resource: 'https://mcp.atlassian.com',
        authorization_servers: [issuer],
      };
    } else if (url.pathname.includes('oauth-authorization-server')) {
      response = {
        ...metadata,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
      };
    } else if (url.pathname === '/register') {
      const registration = JSON.parse(init.body);
      assert.deepEqual(registration.redirect_uris, [f.config.callback]);
      response = { ...registration, client_id: 'sdk-fixture-client' };
    } else if (url.pathname === '/oauth/token') {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('code'), 'sdk-fixture-code');
      assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), challenge);
      response = {
        access_token: 'sdk-private-access',
        refresh_token: 'sdk-private-refresh',
        token_type: 'Bearer',
        expires_in: 3600,
      };
    } else {
      throw new Error(`Unexpected mocked OAuth request: ${url.pathname}`);
    }
    return new Response(JSON.stringify(response), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  });
  const service = createJiraService(f.config, f.store, {
    withClient: async (provider, action) => {
      assert.equal(provider.tokens().access_token, 'sdk-private-access');
      return action({
        callTool: async () => result([{ id: 'target-cloud', url: f.config.site }]),
      });
    },
  });
  const begun = await service.begin(pluginOrigin, f.state, hash(f.verifier));
  const authorization = new URL(begun.authorizationUrl);
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  challenge = authorization.searchParams.get('code_challenge');
  assert.ok(challenge);
  await service.complete(begun.id, new URLSearchParams({
    state: authorization.searchParams.get('state'), iss: issuer, code: 'sdk-fixture-code',
  }));
  const delivered = await service.result(pluginOrigin, f.state, f.verifier);
  assert.equal(delivered.status, 'connected');
  assert.equal(JSON.stringify(delivered).includes('sdk-private'), false);
  assert.ok(requests.includes('/register'));
  assert.ok(requests.includes('/oauth/token'));
});

test('restricts tools/site/origin and retains uncertain-write locks until explicit review', async (t) => {
  const f = await fixture(t);
  const { connected } = await f.login();
  const id = connected.session;
  const catalog = await f.service.rpc(id, pluginOrigin, { method: 'tools/list' });
  assert.equal(catalog.tools.some((tool) => tool.name === 'deleteJiraIssue'), false);
  assert.equal(catalog.tools.some((tool) => tool.name === 'createJiraIssue'), false);
  const request = (name, args = {}) => ({
    method: 'tools/call', params: { name, arguments: { cloudId: 'target-cloud', ...args } },
  });
  await assert.rejects(f.service.rpc(id, pluginOrigin, request('deleteJiraIssue')), /not allowed/);
  await assert.rejects(f.service.rpc(id, pluginOrigin, request('createJiraIssue')), /not allowed/);
  await assert.rejects(f.service.rpc(id, pluginOrigin, request('getJiraIssue', { cloudId: 'wrong-cloud' })), /site is not allowed/);
  await assert.rejects(f.service.rpc(id, 'https://untrusted.example', request('getJiraIssue')), /missing or expired/);
  f.failWrites();
  const comment = request('addOrEditJiraIssueComment', { issueIdOrKey: 'WEB-1', body: 'Reviewed' });
  await assert.rejects(f.service.rpc(id, pluginOrigin, comment), /private-provider/);
  await assert.rejects(f.service.rpc(id, pluginOrigin, comment), /previous Jira write/);
  assert.equal(f.calls.filter((call) => call.name === 'addOrEditJiraIssueComment').length, 1);
  await f.service.acknowledge(id, pluginOrigin, 'WEB-1');
  await assert.rejects(f.service.rpc(id, pluginOrigin, comment), /private-provider/);
  assert.equal(f.calls.filter((call) => call.name === 'addOrEditJiraIssueComment').length, 2);
});

test('rejects creation acknowledgements and serializes concurrent issue writes', async (t) => {
  const f = await fixture(t);
  const { connected } = await f.login();
  const request = {
    method: 'tools/call',
    params: { name: 'editJiraIssue', arguments: { cloudId: 'target-cloud', issueIdOrKey: 'WEB-1', fields: { summary: 'Reviewed' } } },
  };
  await f.service.rpc(connected.session, pluginOrigin, request);
  await assert.rejects(f.service.acknowledge(connected.session, pluginOrigin, 'create'), /Invalid Jira write/);
  assert.equal(f.calls.filter((call) => call.name === 'editJiraIssue').length, 1);
  await f.store.exclusive(connected.session, async () => {
    await assert.rejects(f.service.rpc(connected.session, pluginOrigin, request), /Another Jira operation/);
  });
});

test('expires sessions and rejects invalid identifiers and unsafe Worker configuration', async (t) => {
  const f = await fixture(t);
  const id = identifier();
  await f.store.save(id, { expiresAt: Date.now() - 1, tokens: { access_token: 'expired' } });
  await f.store.prune(true);
  assert.equal(await f.store.read(id), null);
  await assert.rejects(f.store.read('../encryption.key'), /Connect Jira/);
  assert.throws(() => configuration({ PUBLIC_ORIGIN: 'http://public.example' }), /HTTPS/);
  assert.throws(() => configuration({ PUBLIC_ORIGIN: 'https://backend.example' }), /PLUGIN_ORIGINS/);
  assert.throws(() => configuration({
    PUBLIC_ORIGIN: 'https://worker.example.com', PLUGIN_ORIGINS: pluginOrigin,
  }), /SESSION_ENCRYPTION_KEY/);
});

test('HTTP bridge enforces host/origin/session, protects callback cookies, and sanitizes failures', async (t) => {
  const f = await fixture(t);
  const app = createHandler(f.config, f.service);
  const fetch = (url, init) => app(new Request(url, init));
  assert.equal((await fetch('https://untrusted.example/health')).status, 403);
  const base = f.config.publicOrigin;
  const { host } = new URL(f.config.publicOrigin);
  const headers = { Host: host, Origin: pluginOrigin, 'Content-Type': 'application/json' };
  assert.equal((await fetch(`${base}/health`, { headers: { Host: host } })).status, 200);
  const foreign = await fetch(`${base}/rpc`, {
    method: 'OPTIONS', headers: { ...headers, Origin: 'https://untrusted.example' },
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.has('access-control-allow-origin'), false);
  const preflight = await fetch(`${base}/rpc`, { method: 'OPTIONS', headers });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), pluginOrigin);
  const missing = await fetch(`${base}/rpc`, { method: 'POST', headers, body: '{}' });
  assert.equal(missing.status, 401);
  const connect = await fetch(`${base}/connect?${new URLSearchParams({
    origin: pluginOrigin, state: f.state, challenge: hash(f.verifier),
  })}`, { headers: { Host: host }, redirect: 'manual' });
  assert.equal(connect.status, 302);
  assert.match(connect.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  const cookie = connect.headers.get('set-cookie').split(';')[0];
  const id = cookie.split('=')[1];
  const session = await f.store.read(id);
  const callback = await fetch(`${base}/oauth/callback?${new URLSearchParams({
    state: session.pending.state, iss: issuer, code: 'fixture-code',
  })}`, { headers: { Host: host, Cookie: cookie } });
  assert.equal(callback.status, 200);
  assert.match(callback.headers.get('content-security-policy'), /script-src 'nonce-/);
  assert.equal((await callback.text()).includes('fixture-private'), false);
  const delivery = await fetch(`${base}/result`, {
    method: 'POST', headers, body: JSON.stringify({ state: f.state, verifier: f.verifier }),
  });
  const connected = await delivery.json();
  f.failWrites();
  const failure = await fetch(`${base}/rpc`, {
    method: 'POST',
    headers: { ...headers, Authorization: `Bearer ${connected.session}` },
    body: JSON.stringify({
      method: 'tools/call',
      params: {
        name: 'editJiraIssue', arguments: { cloudId: 'target-cloud', issueIdOrKey: 'WEB-1' },
      },
    }),
  });
  assert.equal(failure.status, 502);
  assert.equal((await failure.text()).includes('private-provider'), false);
});
