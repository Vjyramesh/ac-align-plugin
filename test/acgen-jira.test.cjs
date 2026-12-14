const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');

let jira;
before(async () => {
  const source = await readFile(new URL('../tools/acgen/acgen-jira.js', `file://${__filename}`), 'utf8');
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
    callTool: async () => ({ structuredContent: [{ id: 'wrong', url: 'https://another.atlassian.net' }] }),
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

test('does not retry writes after lost responses, rejected tools or unknown issue keys', async () => {
  for (const response of ['network', 'tool-error', 'unknown-key']) {
    let writes = 0;
    const client = fakeClient();
    const baseCall = client.callTool;
    client.callTool = async (request) => {
      if (request.name !== 'createJiraIssue') return baseCall(request);
      writes += 1;
      if (response === 'network') throw new Error('private request details');
      if (response === 'tool-error') return { isError: true, content: [{ type: 'text', text: 'private error' }] };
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
  await assert.rejects(jira.connectJira('not-an-email', 'example'), /Atlassian email/);
});
