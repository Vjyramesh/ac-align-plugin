import { createHash, timingSafeEqual } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { allowsPluginOrigin, HttpError } from './config.js';
import { identifier, validIdentifier } from './sessions.js';
// eslint-disable-next-line import/no-relative-packages -- Bundle the shared static parser.
import { jiraToolData, findJiraCloudId } from '../scripts/jira-mcp.js';

const ENDPOINT = 'https://mcp.atlassian.com/v2/mcp?tools=all';
const SCOPE = 'read:me read:account offline_access read:jira:agent-interface write:jira:agent-interface search:jira:agent-interface';
const READ_TOOLS = new Set([
  'getAccessibleAtlassianResources', 'getJiraIssue', 'searchJiraIssuesUsingJql',
  'listJiraProjects', 'getVisibleJiraProjects', 'listJiraBoards', 'listJiraBoardSprints',
  'listJiraProjectIssueTypesMetadata', 'listJiraIssueTransitions', 'getTransitionsForJiraIssue',
  'listJiraIssueComments',
]);
const WRITE_TOOLS = new Set([
  'createJiraIssue', 'editJiraIssue', 'transitionJiraIssue',
  'addOrEditJiraIssueComment', 'addCommentToJiraIssue',
]);

function trustedAuthorization(url) {
  return url.protocol === 'https:' && !url.username && !url.password
    && (url.hostname === 'atlassian.com' || url.hostname.endsWith('.atlassian.com'));
}

export class OAuthProvider {
  constructor(config, store, id, session, interactive = false) {
    Object.assign(this, {
      config, store, id, session, interactive,
    });
  }

  get redirectUrl() { return this.config.callback; }

  get clientMetadata() {
    return {
      client_name: 'AC Generator DA.live plugin',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    };
  }

  state() {
    if (!this.session.pending) throw new HttpError(401, 'Connect Jira again to start sign-in.');
    return this.session.pending.state;
  }

  clientInformation() { return this.session.client; }

  tokens() { return this.session.tokens; }

  codeVerifier() {
    if (!this.session.verifier) throw new HttpError(400, 'Jira sign-in is missing its proof key. Connect again.');
    return this.session.verifier;
  }

  discoveryState() { return this.session.discovery; }

  async saveClientInformation(client) {
    this.session.client = client;
    await this.save();
  }

  async saveTokens(tokens) {
    this.session.tokens = tokens;
    await this.save();
  }

  async saveCodeVerifier(verifier) {
    this.session.verifier = verifier;
    await this.save();
  }

  async saveDiscoveryState(discovery) {
    const metadata = discovery.authorizationServerMetadata;
    if (!metadata?.issuer || !trustedAuthorization(new URL(metadata.issuer))
      || !metadata.code_challenge_methods_supported?.includes('S256')) {
      throw new HttpError(502, 'Atlassian did not advertise a trusted authorization server with PKCE S256.');
    }
    this.session.discovery = discovery;
    await this.save();
  }

  redirectToAuthorization(url) {
    if (!this.interactive) throw new HttpError(401, 'Jira authorization expired. Connect Jira again.');
    if (!trustedAuthorization(url)) throw new HttpError(502, 'Untrusted Jira sign-in redirect.');
    this.authorizationUrl = url.href;
  }

  async invalidateCredentials(scope) {
    const fields = {
      client: 'client', tokens: 'tokens', verifier: 'verifier', discovery: 'discovery',
    };
    if (scope === 'all') Object.values(fields).forEach((field) => { delete this.session[field]; });
    else if (fields[scope]) delete this.session[fields[scope]];
    await this.save();
  }

  async save() { await this.store.save(this.id, this.session); }
}

const jiraFetch = (input, init) => fetch(input, {
  ...init,
  signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(60000)]),
});

async function withClient(provider, action) {
  const client = new Client(
    { name: 'da-acgen-worker', version: '1.0.0' },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    authProvider: provider,
    fetch: jiraFetch,
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
  });
  try {
    await client.connect(transport, { timeout: 30000 });
    return await action(client);
  } finally {
    await client.close();
  }
}

function data(result) {
  try {
    return jiraToolData(result);
  } catch (error) {
    throw new HttpError(502, error.message);
  }
}

export function validateCallback(session, state, issuer) {
  if (!session.pending || session.pending.expiresAt <= Date.now() || !validIdentifier(state)) {
    throw new HttpError(400, 'Jira sign-in expired or is invalid. Connect again.');
  }
  const actual = Buffer.from(state);
  const expected = Buffer.from(session.pending.state);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new HttpError(400, 'Jira sign-in state does not match.');
  }
  const metadata = session.discovery?.authorizationServerMetadata;
  if (!metadata?.issuer || (issuer !== null && issuer !== metadata.issuer)
    || (metadata.authorization_response_iss_parameter_supported === true && !issuer)) {
    throw new HttpError(400, 'Jira authorization issuer could not be verified.');
  }
}

export function createJiraService(config, store, dependencies = {}) {
  const authorize = dependencies.auth || auth;
  const connect = dependencies.withClient || withClient;
  const provider = (id, session, interactive) => new OAuthProvider(
    config,
    store,
    id,
    session,
    interactive,
  );
  const resultId = (pluginOrigin, state) => createHash('sha256')
    .update(`${pluginOrigin}:${state}`).digest('hex');

  async function begin(pluginOrigin, clientState, challenge) {
    if (!allowsPluginOrigin(config, pluginOrigin)) {
      throw new HttpError(403, 'The plugin origin is not allowed. Check Worker configuration and start sign-in with Connect Jira.');
    }
    if (!validIdentifier(clientState)) {
      throw new HttpError(400, 'Jira sign-in state is missing or invalid. Reload the plugin in this browser and click Connect Jira again.');
    }
    if (!validIdentifier(challenge)) {
      throw new HttpError(400, 'Jira sign-in proof is missing or invalid. Reload the plugin in this browser and click Connect Jira again.');
    }
    await store.prune();
    const id = identifier();
    const delivery = resultId(pluginOrigin, clientState);
    const session = {
      expiresAt: Date.now() + 10 * 60000,
      pluginOrigin,
      clientState,
      delivery,
      pending: { state: identifier(), expiresAt: Date.now() + 10 * 60000 },
      locks: [],
    };
    const oauth = provider(id, session, true);
    await oauth.save();
    await store.save(delivery, {
      expiresAt: session.expiresAt, pluginOrigin, challenge,
    });
    try {
      const authorization = await authorize(oauth, {
        serverUrl: ENDPOINT, scope: SCOPE, fetchFn: jiraFetch,
      });
      if (authorization !== 'REDIRECT' || !oauth.authorizationUrl) {
        throw new HttpError(502, 'Atlassian did not return a sign-in URL.');
      }
      return { id, authorizationUrl: oauth.authorizationUrl };
    } catch (error) {
      await store.delete(id);
      await store.delete(delivery);
      throw error;
    }
  }

  async function complete(id, query) {
    return store.exclusive(id, async () => {
      const session = await store.read(id);
      if (!session) throw new HttpError(400, 'Jira sign-in session is missing. Connect again.');
      validateCallback(session, query.get('state'), query.get('iss'));
      delete session.pending;
      await store.save(id, session);
      if (query.has('error') || !query.get('code')) {
        throw new HttpError(400, 'Jira sign-in was declined or returned no authorization code.');
      }
      const oauth = provider(id, session);
      const authorization = await authorize(oauth, {
        serverUrl: ENDPOINT, authorizationCode: query.get('code'), fetchFn: jiraFetch,
      });
      if (authorization !== 'AUTHORIZED' || !session.tokens) throw new HttpError(401, 'Jira sign-in did not complete.');
      const resources = await connect(oauth, async (client) => data(await client.callTool({
        name: 'getAccessibleAtlassianResources', arguments: {},
      })));
      const cloudId = findJiraCloudId(resources, config.site);
      if (!cloudId) {
        throw new HttpError(403, 'Your Atlassian account cannot access the configured Jira site.');
      }
      session.cloudId = cloudId;
      session.site = config.site;
      session.expiresAt = Date.now() + 8 * 60 * 60000;
      delete session.verifier;
      const access = identifier();
      await store.save(access, session);
      const delivery = await store.read(session.delivery);
      if (!delivery || delivery.pluginOrigin !== session.pluginOrigin) {
        throw new HttpError(400, 'Plugin sign-in request expired. Connect again.');
      }
      await store.save(session.delivery, { ...delivery, access });
      await store.delete(id);
      return { connected: true };
    });
  }

  async function signInResult(pluginOrigin, state, verifier) {
    if (!allowsPluginOrigin(config, pluginOrigin)
      || !validIdentifier(state) || !validIdentifier(verifier)) {
      throw new HttpError(403, 'Invalid plugin sign-in request.');
    }
    const id = resultId(pluginOrigin, state);
    return store.exclusive(id, async () => {
      const delivery = await store.read(id);
      if (!delivery) return { status: 'pending' };
      const proof = createHash('sha256').update(verifier).digest('hex');
      if (!timingSafeEqual(Buffer.from(proof), Buffer.from(delivery.challenge))) {
        throw new HttpError(403, 'Plugin sign-in proof does not match.');
      }
      if (!delivery.access) return { status: 'pending' };
      await store.delete(id);
      return { status: 'connected', session: delivery.access };
    });
  }

  async function authenticated(id, pluginOrigin, action) {
    return store.exclusive(id, async () => {
      const session = await store.read(id);
      if (!session?.tokens || !session.cloudId || session.pluginOrigin !== pluginOrigin) {
        throw new HttpError(401, 'Jira session is missing or expired. Connect Jira again.');
      }
      return action(session);
    });
  }

  async function rpc(id, pluginOrigin, request) {
    return authenticated(id, pluginOrigin, async (session) => {
      if (request.method === 'tools/list') {
        if (request.params?.cursor != null && typeof request.params.cursor !== 'string') {
          throw new HttpError(400, 'Invalid tool cursor.');
        }
        return connect(provider(id, session), async (client) => {
          const result = await client.listTools(request.params || {});
          return {
            ...result,
            tools: result.tools.filter((tool) => READ_TOOLS.has(tool.name)
              || WRITE_TOOLS.has(tool.name)),
          };
        });
      }
      if (request.method !== 'tools/call') throw new HttpError(400, 'Unsupported Jira bridge method.');
      const name = request.params?.name;
      const args = request.params?.arguments;
      if (!READ_TOOLS.has(name) && !WRITE_TOOLS.has(name)) throw new HttpError(403, 'This Jira tool is not allowed.');
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new HttpError(400, 'Invalid Jira arguments.');
      }
      if (name === 'getAccessibleAtlassianResources') {
        return { structuredContent: { resources: [{ id: session.cloudId, url: session.site }] } };
      }
      if (args.cloudId !== session.cloudId) throw new HttpError(403, 'The requested Jira site is not allowed.');
      const write = WRITE_TOOLS.has(name);
      const key = name === 'createJiraIssue' ? 'create' : args.issueIdOrKey || args.issueKey || args.issueId;
      if (write) {
        if (typeof key !== 'string' || !/^(create|[A-Z][A-Z0-9_]*-\d+)$/.test(key)) {
          throw new HttpError(400, 'A valid Jira issue key is required for this write.');
        }
        if (session.locks.includes(key)) throw new HttpError(409, 'Check the previous Jira write before acknowledging another attempt.');
        session.locks.push(key);
        await store.save(id, session);
      }
      const result = await connect(provider(id, session), (client) => client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: 60000 },
      ));
      if (write && key !== 'create') {
        const response = data(result);
        if (response?.error || response?.success === false) throw new HttpError(502, 'Jira rejected the write. Review the ticket before retrying.');
        session.locks = session.locks.filter((locked) => locked !== key);
        await store.save(id, session);
      }
      return result;
    });
  }

  async function acknowledge(id, pluginOrigin, key) {
    if (typeof key !== 'string' || !/^(create|[A-Z][A-Z0-9_]*-\d+)$/.test(key)) {
      throw new HttpError(400, 'Invalid Jira write acknowledgement.');
    }
    return authenticated(id, pluginOrigin, async (session) => {
      session.locks = session.locks.filter((locked) => locked !== key);
      await store.save(id, session);
      return { acknowledged: true };
    });
  }

  async function disconnect(id, pluginOrigin) {
    return authenticated(id, pluginOrigin, async () => {
      dependencies.verification?.disconnect(id);
      await store.delete(id);
      return { disconnected: true };
    });
  }

  async function verify(id, pluginOrigin, input, signal) {
    await authenticated(id, pluginOrigin, () => {});
    if (!dependencies.verification) throw new HttpError(503, 'Cloudflare browser verification is not configured.');
    return dependencies.verification.run(id, input, signal);
  }

  async function cancelVerification(id, pluginOrigin, requestId) {
    await authenticated(id, pluginOrigin, () => {});
    if (!dependencies.verification) throw new HttpError(503, 'Cloudflare browser verification is not configured.');
    return dependencies.verification.cancel(id, requestId);
  }

  return {
    begin,
    complete,
    result: signInResult,
    rpc,
    acknowledge,
    disconnect,
    verify,
    cancelVerification,
    verificationStatus: () => dependencies.verification?.status() || { available: false },
  };
}
