export const JIRA_SITE = 'https://vjyramesh.atlassian.net';
export const MCP_ENDPOINT = 'https://mcp.atlassian.com/v2/mcp?tools=all';
const SDK_BASE = 'https://esm.sh/@modelcontextprotocol/sdk@1.25.2/client/';
const SDK_QUERY = '?bundle&deps=zod@3.25.76';

function toolData(result) {
  if (!result || typeof result !== 'object') {
    throw new Error('Jira returned an invalid tool response. Check Jira before attempting another creation.');
  }
  if (result.isError) {
    throw new Error('Jira rejected the operation. Check MCP scopes, project permissions, and required fields.');
  }
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.filter((part) => part.type === 'text')
    .map((part) => part.text).join('\n');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Jira returned an unrecognized response. Check Jira before attempting another creation.');
  }
}

export function jiraErrorMessage(error) {
  if (error.code === 401 || error.code === 403 || error.name === 'UnauthorizedError') {
    return 'Jira authentication failed. Check your email, scoped MCP token, and admin token-authentication setting.';
  }
  if (error.code === 429) return 'Atlassian rate limit reached. Wait before connecting again.';
  // SDK/network errors can contain request details; never display them with credentials.
  return 'Jira MCP could not complete the request. Check the connection, MCP token scopes, and site permissions.';
}

function asDocument(text) {
  return {
    type: 'doc',
    version: 1,
    content: text.split('\n').map((line) => ({
      type: 'paragraph',
      content: line ? [{ type: 'text', text: line }] : [],
    })),
  };
}

export function issueArguments(schema, {
  cloudId, projectKey, issueType, summary, draft,
}) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(projectKey) || !issueType.trim()
    || !summary.trim() || summary.length > 255 || !draft.trim() || draft.length > 32000) {
    throw new Error('Enter a project key, issue type, summary (up to 255 characters), and draft (up to 32,000 characters).');
  }
  const properties = schema?.properties || {};
  const args = { cloudId };
  if (properties.fields?.type === 'object') {
    args.fields = {
      project: { key: projectKey },
      issuetype: { name: issueType.trim() },
      summary: summary.trim(),
      description: asDocument(draft),
    };
  } else if (properties.projectKey && properties.summary && properties.description
    && (properties.issueTypeName || properties.issueType)) {
    args.projectKey = projectKey;
    args[properties.issueTypeName ? 'issueTypeName' : 'issueType'] = issueType.trim();
    args.summary = summary.trim();
    if (properties.description.type === 'string') args.description = draft;
    else if (properties.description.type === 'object') args.description = asDocument(draft);
    else throw new Error('This Jira MCP description schema is not supported by the plugin.');
  } else {
    throw new Error('This Jira MCP creation schema is not supported by the plugin.');
  }
  const missing = (schema.required || []).filter((name) => !(name in args));
  if (missing.length) {
    throw new Error('This Jira tool requires additional fields that the plugin does not support.');
  }
  return args;
}

export class JiraConnection {
  constructor(client) {
    this.client = client;
    this.cloudId = undefined;
    this.createTool = undefined;
    this.attempted = false;
  }

  async inspect() {
    const tools = [];
    let cursor;
    const seen = new Set();
    do {
      let page;
      try {
        // eslint-disable-next-line no-await-in-loop -- Each page requires the previous cursor.
        page = await this.client.listTools(cursor ? { cursor } : {});
      } catch (error) {
        throw new Error(jiraErrorMessage(error));
      }
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('Jira returned a repeated tool-list cursor.');
      seen.add(cursor);
    } while (cursor);
    this.createTool = tools.find((tool) => tool.name === 'createJiraIssue');
    if (!tools.some((tool) => tool.name === 'getAccessibleAtlassianResources') || !this.createTool) {
      throw new Error('Your token must expose getAccessibleAtlassianResources and createJiraIssue. Check its MCP read/write scopes.');
    }
    let result;
    try {
      result = await this.client.callTool({ name: 'getAccessibleAtlassianResources', arguments: {} });
    } catch (error) {
      throw new Error(jiraErrorMessage(error));
    }
    const resources = toolData(result);
    const sites = Array.isArray(resources) ? resources : resources?.resources;
    if (!Array.isArray(sites)) throw new Error('Jira returned an invalid site list.');
    const site = sites.find((resource) => resource?.url?.replace(/\/$/, '') === JIRA_SITE);
    if (!site || typeof site.id !== 'string' || !site.id) {
      throw new Error('This token cannot access https://vjyramesh.atlassian.net. Connect with an authorized account.');
    }
    this.cloudId = site.id;
  }

  async createIssue(input) {
    if (!this.cloudId || !this.createTool) throw new Error('Connect and test Jira MCP first.');
    if (this.attempted) throw new Error('Check Jira for an existing issue before allowing another creation.');
    const args = issueArguments(this.createTool.inputSchema, { ...input, cloudId: this.cloudId });
    // Lock before the write: a lost response does not mean Jira failed to create the issue.
    this.attempted = true;
    let result;
    try {
      result = await this.client.callTool({
        name: this.createTool.name,
        arguments: args,
      }, undefined, { timeout: 60000 });
    } catch (error) {
      throw new Error(`${jiraErrorMessage(error)} Creation may have succeeded; check Jira before retrying.`);
    }
    const data = toolData(result);
    const key = data.key || data.issue?.key;
    if (typeof key !== 'string' || !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) {
      throw new Error('Jira did not return a valid issue key. Creation may have succeeded; check Jira before retrying.');
    }
    return { key, url: `${JIRA_SITE}/browse/${key}` };
  }

  async close() {
    this.cloudId = undefined;
    this.createTool = undefined;
    await this.client.close();
  }
}

export async function connectJira(email, token) {
  if (!/^[^\s@:]+@[^\s@]+$/.test(email.trim()) || !token.trim()) {
    throw new Error('Enter your Atlassian email and a scoped MCP API token.');
  }
  let client;
  try {
    /* eslint-disable import/no-unresolved -- Browser ESM packages; no local build. */
    const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
      import(`${SDK_BASE}index.js${SDK_QUERY}`),
      import(`${SDK_BASE}streamableHttp.js${SDK_QUERY}`),
    ]);
    /* eslint-enable import/no-unresolved */
    const credentials = new TextEncoder().encode(`${email.trim()}:${token.trim()}`);
    const authorization = `Basic ${btoa(Array.from(credentials, (byte) => String.fromCharCode(byte)).join(''))}`;
    const transport = new StreamableHTTPClientTransport(new URL(MCP_ENDPOINT), {
      requestInit: { headers: { Authorization: authorization }, credentials: 'omit', redirect: 'error' },
      reconnectionOptions: { maxRetries: 0 },
    });
    client = new Client({ name: 'da-acgen', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport, { timeout: 30000 });
  } catch (error) {
    if (client) await client.close();
    throw new Error(jiraErrorMessage(error));
  }
  const connection = new JiraConnection(client);
  try {
    await connection.inspect();
    return connection;
  } catch (error) {
    await connection.close();
    throw error;
  }
}
