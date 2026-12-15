const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');

let jira;
before(async () => {
  const helper = await readFile(new URL('../scripts/jira-mcp.js', `file://${__filename}`), 'utf8');
  const helperURL = `data:text/javascript;base64,${Buffer.from(helper).toString('base64')}`;
  const source = (await readFile(new URL('../tools/acgen/acgen-jira.js', `file://${__filename}`), 'utf8'))
    .replace('../../scripts/jira-mcp.js', helperURL);
  jira = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
});

const schema = {
  type: 'object',
  properties: {
    cloudId: { type: 'string' },
    projectKey: { type: 'string' },
    issueTypeName: { type: 'string' },
    summary: { type: 'string' },
    description: { type: 'string' },
  },
  required: ['cloudId', 'projectKey', 'issueTypeName', 'summary'],
};

const input = {
  projectKey: 'WEB',
  issueType: 'Task',
  summary: 'Hero acceptance criteria',
  draft: '# Hero\n- CTA works on mobile.',
};

function fakeClient(overrides = {}) {
  const calls = [];
  return {
    calls,
    listTools: async ({ cursor }) => (cursor ? {
      tools: [{ name: 'createJiraIssue', inputSchema: schema }],
    } : {
      tools: [{ name: 'getAccessibleAtlassianResources' }],
      nextCursor: 'page-2',
    }),
    callTool: async (request) => {
      calls.push(request);
      if (request.name === 'getAccessibleAtlassianResources') {
        return { content: [{ type: 'text', text: JSON.stringify([{ id: 'target-cloud', url: jira.JIRA_SITE }]) }] };
      }
      return { structuredContent: { key: 'WEB-42', url: 'https://untrusted.example/ignore' } };
    },
    close: async () => {},
    ...overrides,
  };
}

test('discovers paginated tools and validates the exact site without creating anything', async () => {
  const client = fakeClient();
  const connection = new jira.JiraConnection(client);
  await connection.inspect();
  assert.equal(connection.cloudId, 'target-cloud');
  assert.deepEqual(client.calls.map(call => call.name), ['getAccessibleAtlassianResources']);
  const issue = await connection.createIssue(input);
  assert.deepEqual(client.calls[1].arguments, {
    cloudId: 'target-cloud',
    projectKey: 'WEB',
    issueTypeName: 'Task',
    summary: input.summary,
    description: input.draft,
  });
  assert.deepEqual(issue, { key: 'WEB-42', url: `${jira.JIRA_SITE}/browse/WEB-42` });
  await assert.rejects(connection.createIssue(input), /existing issue/);
  assert.equal(client.calls.filter(call => call.name === 'createJiraIssue').length, 1);
});

test('refuses inaccessible sites, missing tools and unsupported additional required fields', async () => {
  const wrongSite = new jira.JiraConnection(fakeClient({
    callTool: async () => ({
      structuredContent: { data: { resources: [{ cloudId: 'wrong', url: 'https://another.atlassian.net' }] } },
    }),
  }));
  await assert.rejects(wrongSite.inspect(), /cannot access/);
  await assert.rejects(wrongSite.createIssue(input), /Connect and test/);
  const missingTool = new jira.JiraConnection(fakeClient({
    listTools: async () => ({ tools: [] }),
  }));
  await assert.rejects(missingTool.inspect(), /must expose/);
  const connection = new jira.JiraConnection(fakeClient());
  await connection.inspect();
  connection.createTool = {
    name: 'createJiraIssue',
    inputSchema: { ...schema, required: [...schema.required, 'unsupportedField'] },
  };
  await assert.rejects(connection.createIssue(input), /additional fields/);
  assert.equal(connection.attempted, false);
});

test('reads Atlassian v2 data envelopes and cloudId from structured and JSON text responses', async () => {
  for (const structured of [true, false]) {
    const client = fakeClient({
      callTool: async (request) => {
        const data = request.name === 'getAccessibleAtlassianResources'
          ? { resources: [{ cloudId: 'v2-cloud', url: jira.JIRA_SITE }] }
          : { key: 'WEB-42' };
        return structured
          ? { structuredContent: { data } }
          : { content: [{ type: 'text', text: JSON.stringify({ data }) }] };
      },
    });
    const connection = new jira.JiraConnection(client);
    await connection.inspect();
    assert.equal(connection.cloudId, 'v2-cloud');
    assert.deepEqual(await connection.createIssue(input), {
      key: 'WEB-42', url: `${jira.JIRA_SITE}/browse/WEB-42`,
    });
  }
});

test('does not retry writes after lost responses, rejected tools or unknown issue keys', async () => {
  for (const response of ['network', 'tool-error', 'envelope-error', 'envelope-data-error', 'unknown-key']) {
    let writes = 0;
    const client = fakeClient();
    const baseCall = client.callTool;
    client.callTool = async (request) => {
      if (request.name !== 'createJiraIssue') return baseCall(request);
      writes += 1;
      if (response === 'network') throw new Error('private request details');
      if (response === 'tool-error') return { isError: true, content: [{ type: 'text', text: 'private error' }] };
      if (response === 'envelope-error') return { structuredContent: { error: true, data: { key: 'WEB-42' } } };
      if (response === 'envelope-data-error') return { structuredContent: { data: { error: true, key: 'WEB-42' } } };
      return { structuredContent: { id: '123' } };
    };
    const connection = new jira.JiraConnection(client);
    await connection.inspect();
    await assert.rejects(connection.createIssue(input), error => {
      assert.ok(!error.message.includes('private'));
      return true;
    });
    await assert.rejects(connection.createIssue(input), /existing issue/);
    assert.equal(writes, 1);
    assert.equal(connection.attempted, true);
  }
});

test('adapts advertised field schemas and rejects invalid destinations or oversized drafts before writing', () => {
  const args = { ...input, cloudId: 'target-cloud' };
  const objectSchema = { properties: { cloudId: {}, fields: { type: 'object' } }, required: ['cloudId', 'fields'] };
  const fields = jira.issueArguments(objectSchema, args).fields;
  assert.deepEqual(fields.project, { key: 'WEB' });
  assert.deepEqual(fields.issuetype, { name: 'Task' });
  assert.equal(fields.description.type, 'doc');
  assert.equal(fields.description.content[1].content[0].text, '- CTA works on mobile.');
  assert.throws(() => jira.issueArguments(schema, { ...args, projectKey: 'https://evil.test' }), /project key/);
  assert.throws(() => jira.issueArguments(schema, { ...args, summary: ' ' }), /summary/);
  assert.throws(() => jira.issueArguments(schema, { ...args, draft: 'x'.repeat(32001) }), /32,000/);
  assert.doesNotThrow(() => jira.issueArguments(schema, { ...args, draft: 'x'.repeat(32000) }));
  assert.throws(() => jira.issueArguments({ properties: {} }, args), /schema is not supported/);
});

test('clears site access on disconnect and sanitizes authentication and transport errors', async () => {
  const connection = new jira.JiraConnection(fakeClient());
  await connection.inspect();
  await connection.close();
  await assert.rejects(connection.createIssue(input), /Connect and test/);
  assert.match(jira.jiraErrorMessage({ code: 401 }), /authentication failed/);
  assert.match(jira.jiraErrorMessage({ code: 429 }), /rate limit/);
  assert.ok(!jira.jiraErrorMessage(new Error('secret-token')).includes('secret-token'));
  await assert.rejects(jira.connectJira('not-a-url'), /Worker HTTPS origin/);
  assert.throws(() => jira.backendOrigin('http://untrusted.example'), /HTTPS backend origin/);
  assert.throws(() => jira.backendOrigin('https://user:password@example.com'), /without a path or credentials/);
  assert.equal(jira.backendOrigin('http://localhost:3101'), 'http://localhost:3101');
});

test('uses the Worker bridge without browser cookies or Atlassian credentials', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    return new Response(JSON.stringify({ tools: [], acknowledged: true }), { status: 200 });
  });
  const client = new jira.JiraBridgeClient('http://localhost:3101', 'opaque-application-session');
  await client.listTools({ cursor: 'next' });
  await client.callTool({ name: 'getJiraIssue', arguments: { cloudId: 'target-cloud' } });
  await client.acknowledgeWrite('WEB-1');
  await client.verifyPage({ requestId: 'fixture-request', url: 'https://page.example/' }, new AbortController().signal);
  await client.cancelVerification('fixture-request');
  await client.close();
  assert.deepEqual(requests.map(request => request.url), [
    'http://localhost:3101/rpc', 'http://localhost:3101/rpc',
    'http://localhost:3101/acknowledge', 'http://localhost:3101/verify',
    'http://localhost:3101/verify/cancel', 'http://localhost:3101/session',
  ]);
  assert.equal(requests[0].credentials, 'omit');
  assert.equal(requests[0].headers.Authorization, 'Bearer opaque-application-session');
  assert.equal(JSON.parse(requests[0].body).method, 'tools/list');
  assert.equal(JSON.parse(requests[1].body).method, 'tools/call');
  assert.equal(JSON.parse(requests[3].body).requestId, 'fixture-request');
  assert.equal(requests[3].headers.Authorization, 'Bearer opaque-application-session');
  assert.equal(JSON.parse(requests[4].body).requestId, 'fixture-request');
  assert.equal(requests[5].method, 'DELETE');
  assert.equal(client.session, '');
});

function tabStorage(t) {
  const previous = globalThis.window;
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  globalThis.window = { sessionStorage: storage };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  return { values, storage };
}

test('restores a tab session using read-only discovery without reopening OAuth or replaying writes', async (t) => {
  const { values } = tabStorage(t);
  const session = 'a'.repeat(64);
  const original = new jira.JiraConnection(new jira.JiraBridgeClient('https://worker.example', session));
  jira.rememberJiraSession(original);
  assert.deepEqual(JSON.parse([...values.values()][0]), { origin: 'https://worker.example', session });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    const body = JSON.parse(options.body);
    return Response.json(body.method === 'tools/list'
      ? { tools: [{ name: 'getAccessibleAtlassianResources' }, { name: 'getJiraIssue' }] }
      : { structuredContent: [{ id: 'target-cloud', url: jira.JIRA_SITE }] });
  });
  const restored = await jira.restoreJira();
  assert.equal(restored.cloudId, 'target-cloud');
  assert.equal(restored.client.session, session);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.url === 'https://worker.example/rpc'
    && request.headers.Authorization === `Bearer ${session}`));
  assert.equal(JSON.parse(requests[1].body).params.name, 'getAccessibleAtlassianResources');
  jira.forgetJiraSession();
  assert.equal(values.size, 0);
  assert.equal(await jira.restoreJira(), undefined);
  assert.equal(requests.length, 2);
});

test('clears expired handles but preserves them when the Worker is temporarily unreachable', async (t) => {
  const { values } = tabStorage(t);
  const connection = new jira.JiraConnection(new jira.JiraBridgeClient('https://worker.example', 'b'.repeat(64)));
  let expired = true;
  t.mock.method(globalThis, 'fetch', async () => {
    if (expired) return Response.json({ error: 'Session expired.' }, { status: 401 });
    throw new Error('private-network-details');
  });
  jira.rememberJiraSession(connection);
  await assert.rejects(jira.restoreJira(), /expired or was revoked/);
  assert.equal(values.size, 0);
  jira.rememberJiraSession(connection);
  expired = false;
  await assert.rejects(jira.restoreJira(), /Jira MCP could not complete/);
  assert.equal(values.size, 1);
});

test('rejects malformed saved sessions and reports blocked tab storage explicitly', async (t) => {
  const { values, storage } = tabStorage(t);
  storage.setItem('acgen-jira-session-v1', JSON.stringify({ origin: 'javascript:alert(1)', session: 'c'.repeat(64) }));
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Must not fetch'); });
  await assert.rejects(jira.restoreJira(), /invalid and has been cleared/);
  assert.equal(values.size, 0);
  assert.equal(fetchMock.mock.callCount(), 0);
  Object.defineProperty(globalThis.window, 'sessionStorage', {
    get: () => { throw new Error('Storage blocked'); },
  });
  await assert.rejects(jira.restoreJira(), /tab storage is unavailable/);
  assert.throws(() => jira.forgetJiraSession(), /tab storage is unavailable/);
});

test('does not release local locks if backend acknowledgement fails', async () => {
  const connection = new jira.JiraConnection(fakeClient({
    acknowledgeWrite: async () => { throw new Error('Backend acknowledgement failed.'); },
  }));
  connection.writeLocks.add('WEB-1');
  connection.attempted = true;
  await assert.rejects(connection.acknowledgeWrite('WEB-1'), /acknowledgement failed/);
  await assert.rejects(connection.acknowledgeWrite('create'), /acknowledgement failed/);
  assert.equal(connection.writeLocks.has('WEB-1'), true);
  assert.equal(connection.attempted, true);
});

function liveIssue(key = 'WEB-1', category = 'done', updated = '2026-12-14T09:00:00Z') {
  return {
    key,
    fields: {
      summary: 'Hero <script>not executable</script>',
      description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'AC: the CTA works.' }] }] },
      status: { name: category, statusCategory: { key: category } },
      issuetype: { name: 'Story' },
      assignee: { displayName: 'Test user' },
      updated,
    },
  };
}

function liveTool(name, properties, required = []) {
  return {
    name,
    inputSchema: {
      type: 'object',
      properties: { cloudId: { type: 'string' }, ...properties },
      required: ['cloudId', ...required],
    },
  };
}

function liveClient(responses = {}, tools) {
  const string = { type: 'string' };
  const integer = { type: 'integer' };
  const issue = { issueIdOrKey: string };
  const pagination = { startAt: integer, maxResults: integer };
  return fakeClient({
    listTools: async () => ({
      tools: [{ name: 'getAccessibleAtlassianResources' }, ...(tools || [
        liveTool('getJiraIssue', issue, ['issueIdOrKey']),
        liveTool('searchJiraIssuesUsingJql', {
          jql: string, nextPageToken: string, maxResults: integer, fields: { type: 'array' },
        }, ['jql']),
        liveTool('listJiraProjects', pagination),
        liveTool('listJiraBoards', { ...pagination, projectKeyOrId: string }),
        liveTool('listJiraBoardSprints', { ...pagination, boardId: integer }, ['boardId']),
        liveTool('editJiraIssue', { ...issue, fields: { type: 'object' } }, ['issueIdOrKey', 'fields']),
        liveTool('listJiraIssueTransitions', issue, ['issueIdOrKey']),
        liveTool('transitionJiraIssue', { ...issue, transition: { type: 'object' } }, ['issueIdOrKey', 'transition']),
        liveTool('listJiraIssueComments', { ...issue, ...pagination }, ['issueIdOrKey']),
        liveTool('addOrEditJiraIssueComment', { ...issue, body: { type: 'object' } }, ['issueIdOrKey', 'body']),
      ])],
    }),
    async callTool(request) {
      this.calls.push(request);
      if (request.name === 'getAccessibleAtlassianResources') {
        return { structuredContent: [{ id: 'target-cloud', url: jira.JIRA_SITE }] };
      }
      const respond = responses[request.name];
      if (respond) return respond(request.arguments);
      if (request.name === 'getJiraIssue') return { structuredContent: liveIssue(request.arguments.issueIdOrKey) };
      if (request.name === 'listJiraIssueTransitions') {
        return { structuredContent: { transitions: [{ id: '31', name: 'Done' }] } };
      }
      return { structuredContent: { success: true } };
    },
  });
}

test('allows read-only access and fetches project, board, sprint and issue pages for the exact site', async () => {
  const client = liveClient({
    listJiraProjects: args => ({
      structuredContent: {
        values: [{ key: args.startAt ? 'APP' : 'WEB', name: 'Project' }],
        total: 2, startAt: args.startAt,
      },
    }),
    listJiraBoards: () => ({ structuredContent: { values: [{ id: 8, name: 'Web board' }], isLast: true } }),
    listJiraBoardSprints: () => ({ structuredContent: { values: [{ id: 12, name: 'Sprint 12' }], isLast: true } }),
  });
  const connection = new jira.JiraConnection(client);
  await connection.inspect();
  assert.equal(connection.hasTool('createJiraIssue'), false);
  assert.deepEqual((await connection.projects()).map(project => project.key), ['WEB', 'APP']);
  await connection.boards('WEB');
  await connection.sprints('8');
  assert.deepEqual(client.calls.find(call => call.name === 'listJiraBoardSprints').arguments, {
    cloudId: 'target-cloud', boardId: 8, startAt: 0, maxResults: 50,
  });
  assert.ok(client.calls.filter(call => call.name !== 'getAccessibleAtlassianResources')
    .every(call => call.arguments.cloudId === 'target-cloud'));
});

test('aggregates every search page, validates status categories, and scopes quoted search text', async () => {
  const client = liveClient({
    searchJiraIssuesUsingJql: args => ({
      structuredContent: args.nextPageToken
        ? { issues: [liveIssue('WEB-3', 'new')], isLast: true }
        : { issues: [liveIssue('WEB-1'), liveIssue('WEB-2', 'indeterminate')], nextPageToken: 'next' },
    }),
  });
  const connection = new jira.JiraConnection(client);
  await connection.inspect();
  assert.deepEqual(await connection.progress({ projectKey: 'WEB', sprintId: '12' }), {
    total: 3, done: 1, active: 1, todo: 1, percent: 33,
  });
  const calls = client.calls.filter(call => call.name === 'searchJiraIssuesUsingJql');
  assert.equal(calls[1].arguments.nextPageToken, 'next');
  assert.equal(calls[0].arguments.jql, 'project = "WEB" AND sprint = 12 ORDER BY key ASC');
  assert.equal(jira.scopeJql({ projectKey: 'WEB', search: 'web-42' }), 'project = "WEB" AND key = "WEB-42" ORDER BY key ASC');
  assert.ok(jira.scopeJql({ projectKey: 'WEB', search: '") OR project = OTHER' }).includes('AND text ~ "'));
  assert.throws(() => jira.scopeJql({ projectKey: 'WEB" OR x' }), /valid Jira project/);
  assert.throws(() => jira.scopeJql({ projectKey: 'WEB', sprintId: '12 OR x' }), /valid sprint/);
  assert.throws(() => jira.summarizeIssues([{ category: undefined }]), /status categories/);
});

test('refuses incomplete, repeated, and changing search pages instead of displaying partial progress', async () => {
  for (const response of [
    () => ({ issues: [liveIssue()] }),
    () => ({ issues: [liveIssue()], nextPageToken: 'repeat' }),
    () => ({ issues: [], isLast: false }),
  ]) {
    const connection = new jira.JiraConnection(liveClient({
      searchJiraIssuesUsingJql: () => ({ structuredContent: response() }),
    }));
    await connection.inspect();
    await assert.rejects(connection.progress({ projectKey: 'WEB' }), /pagination|pagination metadata|paging|partial|changed/);
  }
});

test('edits only changed fields, preserves untouched rich descriptions, and refuses stale versions', async () => {
  const client = liveClient();
  const connection = new jira.JiraConnection(client);
  await connection.inspect();
  const original = await connection.getIssue('WEB-1');
  assert.equal(original.description, 'AC: the CTA works.');
  assert.deepEqual(original.descriptionContent, liveIssue().fields.description);
  await connection.editIssue(original, { summary: 'Updated summary' });
  const write = client.calls.find(call => call.name === 'editJiraIssue');
  assert.deepEqual(write.arguments.fields, { summary: 'Updated summary' });
  assert.equal(write.arguments.issueIdOrKey, 'WEB-1');
  assert.equal(connection.writeLocks.size, 0);
  await assert.rejects(connection.editIssue({ ...original, updated: 'old-version' }, { summary: 'Another' }), /changed in Jira/);
  await assert.rejects(connection.editIssue(original, { summary: original.summary }), /no ticket changes/);
  assert.equal(client.calls.filter(call => call.name === 'editJiraIssue').length, 1);
});

test('validates transitions and comments, locks uncertain writes, and never retries automatically', async () => {
  let writes = 0;
  const client = liveClient({
    addOrEditJiraIssueComment: () => {
      writes += 1;
      throw new Error('private token must not be exposed');
    },
  });
  const connection = new jira.JiraConnection(client);
  await connection.inspect();
  const original = await connection.getIssue('WEB-1');
  await connection.transitionIssue(original, '31');
  assert.deepEqual(client.calls.find(call => call.name === 'transitionJiraIssue').arguments.transition, { id: '31' });
  await assert.rejects(connection.transitionIssue(original, '999'), /no longer available/);
  await assert.rejects(connection.addComment(original, ''), /Enter a comment/);
  await assert.rejects(connection.addComment(original, 'Review complete.'), error => {
    assert.match(error.message, /uncertain/);
    assert.ok(!error.message.includes('private token'));
    return true;
  });
  await assert.rejects(connection.addComment(original, 'Review complete.'), /previous write/);
  assert.equal(writes, 1);
  assert.equal(connection.writeLocks.has('WEB-1'), true);
  await connection.acknowledgeWrite('WEB-1');
  assert.equal(connection.writeLocks.has('WEB-1'), false);
  const request = client.calls.find(call => call.name === 'addOrEditJiraIssueComment');
  assert.equal(request.arguments.body.type, 'doc');
  assert.equal(request.arguments.body.content[0].content[0].text, 'Review complete.');
});
