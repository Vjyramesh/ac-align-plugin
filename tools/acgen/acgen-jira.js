/* eslint max-classes-per-file: ["error", 2] -- Jira adapter and authenticated Worker client. */
import { jiraToolData as toolData, findJiraCloudId } from '../../scripts/jira-mcp.js';

export const JIRA_SITE = 'https://vjyramesh.atlassian.net';

export function jiraErrorMessage(error) {
  if (error.backend) return error.message;
  if (error.code === 401 || error.code === 403 || error.name === 'UnauthorizedError') {
    return 'Jira authentication failed. Connect Jira again and check your Atlassian app permissions.';
  }
  if (error.code === 429) return 'Atlassian rate limit reached. Wait before connecting again.';
  // SDK/network errors can contain request details; never display them with credentials.
  return 'Jira MCP could not complete the request. Check the Cloudflare Worker, app authorization, and site permissions.';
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

const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

export function documentText(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (typeof value !== 'object') throw new Error('Jira returned unsupported rich text.');
  if (value.type === 'text') return value.text || '';
  if (value.type === 'hardBreak') return '\n';
  if (value.type === 'mention') return value.attrs?.text || '[mention]';
  const text = (value.content || []).map(documentText).join('');
  return ['paragraph', 'heading', 'listItem', 'codeBlock', 'tableRow'].includes(value.type)
    ? `${text}\n` : text;
}

export function normalizeIssue(data) {
  const issue = data?.issue || data;
  const fields = issue?.fields;
  if (!ISSUE_KEY.test(issue?.key) || !fields || typeof fields.summary !== 'string') {
    throw new Error('Jira returned an unsupported issue response.');
  }
  return {
    key: issue.key,
    summary: fields.summary,
    description: documentText(fields.description).trimEnd(),
    descriptionContent: fields.description,
    status: fields.status?.name || 'Unknown',
    category: fields.status?.statusCategory?.key,
    type: fields.issuetype?.name || 'Unknown',
    assignee: fields.assignee?.displayName || 'Unassigned',
    updated: fields.updated,
    url: `${JIRA_SITE}/browse/${issue.key}`,
  };
}

export function scopeJql({
  projectKey, sprintId, search = '', issueType = '',
}) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(projectKey)) throw new Error('Choose a valid Jira project first.');
  let jql = `project = "${projectKey}"`;
  if (sprintId) {
    if (!/^\d+$/.test(String(sprintId))) throw new Error('Choose a valid sprint.');
    jql += ` AND sprint = ${sprintId}`;
  }
  if (issueType) jql += ` AND issuetype = ${JSON.stringify(issueType)}`;
  if (search.trim()) {
    const query = search.trim();
    jql += ISSUE_KEY.test(query.toUpperCase())
      ? ` AND key = "${query.toUpperCase()}"`
      : ` AND text ~ ${JSON.stringify(`"${query.replace(/["\\]/g, '\\$&')}"`)}`;
  }
  return `${jql} ORDER BY key ASC`;
}

export function summarizeIssues(issues) {
  const counts = {
    total: issues.length, done: 0, active: 0, todo: 0,
  };
  issues.forEach((issue) => {
    const field = { done: 'done', indeterminate: 'active', new: 'todo' }[issue.category];
    if (!field) throw new Error('Jira did not return status categories. Progress cannot be calculated reliably.');
    counts[field] += 1;
  });
  return { ...counts, percent: counts.total ? Math.round((counts.done / counts.total) * 100) : 0 };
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
    this.tools = new Map();
    this.writeLocks = new Set();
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
        if (error.backend) throw error;
        throw new Error(jiraErrorMessage(error));
      }
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('Jira returned a repeated tool-list cursor.');
      seen.add(cursor);
    } while (cursor);
    this.createTool = tools.find((tool) => tool.name === 'createJiraIssue');
    this.tools = new Map(tools.map((tool) => [tool.name, tool]));
    if (!this.hasTool('getAccessibleAtlassianResources')
      || !['createJiraIssue', 'getJiraIssue', 'searchJiraIssuesUsingJql'].some((name) => this.hasTool(name))) {
      throw new Error('Your connection must expose getAccessibleAtlassianResources and Jira read or write tools. Check app authorization.');
    }
    let result;
    try {
      result = await this.client.callTool({ name: 'getAccessibleAtlassianResources', arguments: {} });
    } catch (error) {
      if (error.backend) throw error;
      throw new Error(jiraErrorMessage(error));
    }
    const resources = toolData(result);
    const cloudId = findJiraCloudId(resources, JIRA_SITE);
    if (!cloudId) {
      throw new Error('This account cannot access https://vjyramesh.atlassian.net. Connect with an authorized account.');
    }
    this.cloudId = cloudId;
  }

  hasTool(...names) {
    return names.some((name) => this.tools.has(name));
  }

  tool(...names) {
    if (!this.cloudId) throw new Error('Connect and test Jira MCP first.');
    const tool = names.map((name) => this.tools.get(name)).find(Boolean);
    if (!tool) throw new Error(`Jira MCP does not expose ${names[0]}. Check app authorization and admin permissions.`);
    return tool;
  }

  parameter(tool, names, value) {
    const properties = this.tools.get(tool.name)?.inputSchema?.properties || {};
    const name = names.find((candidate) => properties[candidate]);
    if (!name) throw new Error(`The ${tool.name} schema is not supported (${names[0]} is missing).`);
    const schema = properties[name];
    return { [name]: schema.type === 'integer' || schema.type === 'number' ? Number(value) : value };
  }

  async invoke(tool, values, writeKey) {
    const properties = tool.inputSchema?.properties || {};
    if (!properties.cloudId) throw new Error(`The ${tool.name} schema does not support a site-specific cloudId.`);
    const args = { cloudId: this.cloudId, ...values };
    const missing = (tool.inputSchema.required || []).filter((name) => !(name in args));
    if (missing.length) {
      throw new Error(`The ${tool.name} tool requires unsupported fields: ${missing.join(', ')}.`);
    }
    if (writeKey) {
      if (this.writeLocks.has(writeKey)) throw new Error('A previous write needs review in Jira before another write is allowed.');
      this.writeLocks.add(writeKey);
    }
    let result;
    try {
      result = await this.client.callTool(
        { name: tool.name, arguments: args },
        undefined,
        { timeout: 60000 },
      );
    } catch (error) {
      const warning = writeKey ? ' The write outcome is uncertain; check Jira before retrying.' : '';
      throw new Error(`${jiraErrorMessage(error)}${warning}`);
    }
    const data = toolData(result);
    if (data?.error || data?.success === false) throw new Error('Jira rejected the operation. Check permissions and required fields.');
    if (writeKey) this.writeLocks.delete(writeKey);
    return data;
  }

  async readPage(tool, values, collection, page = {}) {
    const properties = tool.inputSchema?.properties || {};
    const args = { ...values };
    if (properties.maxResults) args.maxResults = 50;
    if (properties.startAt) args.startAt = page.startAt || 0;
    if (page.token) {
      Object.assign(args, this.parameter(tool, ['nextPageToken', 'cursor'], page.token));
    }
    const data = await this.invoke(tool, args);
    const items = Array.isArray(data) ? data : data?.[collection] || data?.values;
    if (!Array.isArray(items)) throw new Error(`Jira returned an unsupported ${collection} list.`);
    const startAt = page.startAt || 0;
    const nextToken = data.nextPageToken || data.nextCursor;
    let next;
    if (Number.isInteger(data.startAt) && properties.startAt && data.startAt !== startAt) {
      throw new Error('Jira returned the wrong page offset. Refresh instead of using incomplete results.');
    }
    if (nextToken) next = { token: nextToken, startAt: startAt + items.length };
    else if (data.isLast === false || data.isLastPage === false
      || (Number.isInteger(data.total) && startAt + items.length < data.total)) {
      if (!properties.startAt || !items.length) throw new Error('Jira pagination could not advance. No complete result can be shown.');
      next = { startAt: startAt + items.length };
    } else if (data.isLast !== true && data.isLastPage !== true && !Number.isInteger(data.total)
      && (items.length >= (data.maxResults || 50)
        || ['startAt', 'maxResults', 'nextPageToken', 'cursor'].some((name) => properties[name]))) {
      throw new Error('Jira omitted pagination metadata. Refusing to show a potentially incomplete result.');
    }
    return { items, next };
  }

  async collect(tool, values, collection) {
    const items = [];
    const cursors = new Set();
    let page;
    do {
      // eslint-disable-next-line no-await-in-loop -- Jira pages depend on the previous cursor.
      const result = await this.readPage(tool, values, collection, page);
      items.push(...result.items);
      page = result.next;
      const cursor = page?.token || JSON.stringify(page);
      if (page && (cursors.has(cursor) || items.length >= 10000)) {
        throw new Error('Jira results exceed safe paging limits or repeat a cursor. Narrow the scope; no partial totals are shown.');
      }
      cursors.add(cursor);
    } while (page);
    return items;
  }

  async projects() {
    return this.collect(this.tool('listJiraProjects', 'getVisibleJiraProjects'), {}, 'projects');
  }

  async boards(projectKey) {
    const tool = this.tool('listJiraBoards');
    const args = {};
    if (tool.inputSchema?.properties?.projectKeyOrId) args.projectKeyOrId = projectKey;
    return this.collect(tool, args, 'boards');
  }

  async sprints(boardId) {
    const tool = this.tool('listJiraBoardSprints');
    return this.collect(tool, this.parameter(tool, ['boardId'], boardId), 'sprints');
  }

  async issueTypes(projectKey) {
    const tool = this.tool('listJiraProjectIssueTypesMetadata');
    return this.collect(tool, this.parameter(tool, ['projectIdOrKey', 'projectKey'], projectKey), 'issueTypes');
  }

  async search(scope, page) {
    const tool = this.tool('searchJiraIssuesUsingJql');
    const args = this.parameter(tool, ['jql'], scopeJql(scope));
    if (tool.inputSchema?.properties?.fields) {
      const fields = ['summary', 'status', 'issuetype', 'assignee', 'updated', 'description'];
      args.fields = tool.inputSchema.properties.fields.type === 'string' ? fields.join(',') : fields;
    }
    const result = await this.readPage(tool, args, 'issues', page);
    return { ...result, items: result.items.map(normalizeIssue) };
  }

  async progress(scope) {
    const items = [];
    const seen = new Set();
    const cursors = new Set();
    let page;
    do {
      // eslint-disable-next-line no-await-in-loop -- Complete scope counts require every page.
      const result = await this.search(scope, page);
      result.items.forEach((item) => {
        if (seen.has(item.key)) throw new Error('Jira changed during pagination. Refresh the overview; no partial totals are shown.');
        seen.add(item.key);
        items.push(item);
      });
      page = result.next;
      const cursor = page?.token || JSON.stringify(page);
      if (page && (cursors.has(cursor) || items.length >= 10000)) {
        throw new Error('Progress exceeds paging limits. Narrow the scope; no partial totals are shown.');
      }
      cursors.add(cursor);
    } while (page);
    return summarizeIssues(items);
  }

  async getIssue(key) {
    if (!ISSUE_KEY.test(key)) throw new Error('Choose a valid Jira issue key.');
    const tool = this.tool('getJiraIssue');
    const data = await this.invoke(tool, this.parameter(tool, ['issueIdOrKey', 'issueKey', 'issueId'], key));
    const issue = normalizeIssue(data);
    if (issue.key !== key) throw new Error('Jira returned a different ticket than requested.');
    return issue;
  }

  async transitions(key) {
    const tool = this.tool('listJiraIssueTransitions', 'getTransitionsForJiraIssue');
    const data = await this.invoke(tool, this.parameter(tool, ['issueIdOrKey', 'issueKey', 'issueId'], key));
    const transitions = Array.isArray(data) ? data : data?.transitions;
    if (!Array.isArray(transitions)) throw new Error('Jira returned unsupported transitions.');
    return transitions;
  }

  async comments(key, page) {
    const tool = this.tool('listJiraIssueComments');
    return this.readPage(tool, this.parameter(tool, ['issueIdOrKey', 'issueKey', 'issueId'], key), 'comments', page);
  }

  async checkCurrent(original) {
    if (this.writeLocks.has(original.key)) throw new Error('Check the previous write in Jira and acknowledge it before another write.');
    const current = await this.getIssue(original.key);
    if (!original.updated || current.updated !== original.updated) {
      throw new Error('This ticket changed in Jira or has no version timestamp. Refresh its details before saving.');
    }
  }

  async editIssue(original, changes) {
    const tool = this.tool('editJiraIssue');
    const fields = {};
    if (typeof changes.summary === 'string' && changes.summary !== original.summary) {
      if (!changes.summary.trim() || changes.summary.length > 255) throw new Error('Enter a summary of 1 to 255 characters.');
      fields.summary = changes.summary.trim();
    }
    if (typeof changes.description === 'string' && changes.description !== original.description) {
      if (changes.description.length > 32000) throw new Error('Description exceeds 32,000 characters.');
      fields.description = asDocument(changes.description);
    }
    if (!Object.keys(fields).length) throw new Error('There are no ticket changes to save.');
    const args = this.parameter(tool, ['issueIdOrKey', 'issueKey', 'issueId'], original.key);
    Object.assign(args, this.parameter(tool, ['fields'], fields));
    await this.checkCurrent(original);
    await this.invoke(tool, args, original.key);
  }

  async transitionIssue(original, transitionId) {
    const tool = this.tool('transitionJiraIssue');
    const transitions = await this.transitions(original.key);
    if (!transitions.some((transition) => String(transition.id) === transitionId)) {
      throw new Error('That transition is no longer available. Refresh the ticket.');
    }
    const args = this.parameter(tool, ['issueIdOrKey', 'issueKey', 'issueId'], original.key);
    if (tool.inputSchema?.properties?.transitionId) args.transitionId = transitionId;
    else Object.assign(args, this.parameter(tool, ['transition'], { id: transitionId }));
    await this.checkCurrent(original);
    await this.invoke(tool, args, original.key);
  }

  async addComment(original, text) {
    if (!text.trim() || text.length > 32000) throw new Error('Enter a comment of 1 to 32,000 characters.');
    const tool = this.tool('addOrEditJiraIssueComment', 'addCommentToJiraIssue');
    const args = this.parameter(tool, ['issueIdOrKey', 'issueKey', 'issueId'], original.key);
    const field = ['body', 'commentBody', 'comment'].find((name) => tool.inputSchema?.properties?.[name]);
    if (!field) throw new Error('The Jira comment schema is not supported.');
    args[field] = tool.inputSchema.properties[field].type === 'object' ? asDocument(text) : text;
    await this.checkCurrent(original);
    await this.invoke(tool, args, original.key);
  }

  async acknowledgeWrite(key) {
    if (this.client.acknowledgeWrite) await this.client.acknowledgeWrite(key);
    this.writeLocks.delete(key);
    if (key === 'create') this.attempted = false;
  }

  async verifyPage(input, signal) {
    if (!this.cloudId || !this.client.verifyPage) throw new Error('Connect Jira through the updated Cloudflare Worker before verifying.');
    return this.client.verifyPage(input, signal);
  }

  async cancelVerification(requestId) {
    return this.client.cancelVerification(requestId);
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
    this.tools.clear();
    this.writeLocks.clear();
    await this.client.close();
  }
}

export function backendOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Enter the Cloudflare Worker HTTPS origin, or an HTTP loopback origin for Wrangler development.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use an HTTPS backend origin, or HTTP loopback for development, without a path or credentials.');
  }
  return url.origin;
}

const SESSION_STORAGE_KEY = 'acgen-jira-session-v1';

function sessionStorageAction(action) {
  try {
    return action(window.sessionStorage);
  } catch {
    throw new Error('Browser tab storage is unavailable. Jira sign-in cannot be remembered or cleared across reloads in this browser context.');
  }
}

export function forgetJiraSession() {
  sessionStorageAction((storage) => storage.removeItem(SESSION_STORAGE_KEY));
}

export function rememberJiraSession(connection) {
  const { origin, session } = connection.client;
  const record = JSON.stringify({ origin: backendOrigin(origin), session });
  sessionStorageAction((storage) => storage.setItem(SESSION_STORAGE_KEY, record));
}

export class JiraBridgeClient {
  constructor(origin, session) {
    this.origin = backendOrigin(origin);
    this.session = session;
  }

  async request(path, method, body, { signal, timeout = 95000 } = {}) {
    let response;
    try {
      response = await fetch(`${this.origin}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.session}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(timeout),
        ]),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error('The Jira Cloudflare Worker is unreachable. Check its URL, deployment, and allowed plugin origins.');
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('The Jira Worker returned an invalid response.');
    }
    if (!response.ok) {
      const error = new Error(typeof data.error === 'string' ? data.error : 'The Jira backend rejected the request.');
      error.backend = true;
      error.code = response.status;
      throw error;
    }
    return data;
  }

  async listTools(params = {}) {
    return this.request('/rpc', 'POST', { method: 'tools/list', params });
  }

  async callTool(params) {
    return this.request('/rpc', 'POST', { method: 'tools/call', params });
  }

  async acknowledgeWrite(key) {
    await this.request('/acknowledge', 'POST', { key });
  }

  async verifyPage(input, signal) {
    return this.request('/verify', 'POST', input, { signal, timeout: 190000 });
  }

  async cancelVerification(requestId) {
    return this.request('/verify/cancel', 'POST', { requestId }, { timeout: 10000 });
  }

  async close() {
    try {
      await this.request('/session', 'DELETE');
    } finally {
      this.session = '';
    }
  }
}

export async function restoreJira() {
  const saved = sessionStorageAction((storage) => storage.getItem(SESSION_STORAGE_KEY));
  if (!saved) return undefined;
  let record;
  try {
    record = JSON.parse(saved);
    if (!record || backendOrigin(record.origin) !== record.origin
      || typeof record.session !== 'string' || !/^[a-f0-9]{64}$/.test(record.session)) {
      throw new Error('Invalid saved session.');
    }
  } catch {
    forgetJiraSession();
    throw new Error('The saved Jira session was invalid and has been cleared. Connect Jira again.');
  }
  const connection = new JiraConnection(new JiraBridgeClient(record.origin, record.session));
  try {
    await connection.inspect();
    return connection;
  } catch (error) {
    if ([401, 403].includes(error.code)) {
      forgetJiraSession();
      throw new Error('The saved Jira session expired or was revoked. Connect Jira again.');
    }
    // Keep the handle on transport failures so a temporary outage does not sign the user out.
    throw error;
  }
}

export async function connectJira(backend, signal) {
  const origin = backendOrigin(backend);
  const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const state = hex(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = hex(crypto.getRandomValues(new Uint8Array(32)));
  const popup = window.open('about:blank', '_blank', 'popup,width=600,height=760');
  if (!popup) throw new Error('Allow pop-ups to sign in to Atlassian.');
  popup.opener = null;
  let challenge;
  try {
    challenge = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  } catch {
    popup.close();
    throw new Error('This browser could not prepare secure Jira sign-in. Use an HTTPS or localhost plugin URL.');
  }
  const session = await new Promise((resolve, reject) => {
    let timeout;
    let interval;
    let polling = false;
    let finished = false;
    let cancel;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', cancel);
      clearTimeout(timeout);
      clearInterval(interval);
      popup.close();
      if (error) reject(error);
      else resolve(value);
    };
    const poll = async () => {
      if (polling || finished) return;
      polling = true;
      try {
        const response = await fetch(`${origin}/result`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state, verifier }),
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10000)]),
        });
        const data = await response.json();
        if (!response.ok) throw new Error('Jira sign-in could not be checked. Verify the backend configuration and allowed plugin origins.');
        if (data.status === 'connected') {
          if (!/^[a-f0-9]{64}$/.test(data.session)) throw new Error('Jira sign-in returned an invalid session.');
          finish(undefined, data.session);
        } else if (data.status !== 'pending') {
          throw new Error('The Jira backend returned an invalid sign-in status.');
        }
      } catch {
        finish(new Error('Jira sign-in could not complete. Check the Cloudflare Worker URL, allowed origins, and the sign-in window.'));
      } finally {
        polling = false;
      }
    };
    cancel = () => finish(new Error('Jira sign-in cancelled.'));
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) {
      cancel();
      return;
    }
    timeout = setTimeout(() => finish(new Error('Jira sign-in timed out. Connect again.')), 5 * 60000);
    interval = setInterval(poll, 1500);
    const url = new URL('/connect', origin);
    url.searchParams.set('origin', window.location.origin);
    url.searchParams.set('state', state);
    url.searchParams.set('challenge', challenge);
    try {
      popup.location.href = url.href;
    } catch {
      finish(new Error('The Jira sign-in window could not open. Allow pop-ups and connect again.'));
    }
  });
  const connection = new JiraConnection(new JiraBridgeClient(origin, session));
  try {
    await connection.inspect();
    return connection;
  } catch (error) {
    await connection.close();
    throw error;
  }
}
