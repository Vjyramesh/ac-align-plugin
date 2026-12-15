const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { chromium } = require('playwright');

test('the workspace restores Jira after real page reloads and forgets the session on disconnect', async (t) => {
  const server = createServer(async (request, response) => {
    if (request.url === '/setup') {
      response.end('<!doctype html><title>Session fixture</title>');
      return;
    }
    const path = new URL(request.url, 'http://localhost').pathname;
    try {
      const source = await readFile(new URL(`..${path}`, `file://${__filename}`));
      response.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript'
        : path.endsWith('.css') ? 'text/css' : 'text/html');
      response.end(source);
    } catch (error) {
      response.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    // Keep this test offline while exercising the real workspace modules.
    customElements.define('sp-textfield', class extends HTMLElement {
      get value() { return this.currentValue ?? this.getAttribute('value') ?? ''; }
      set value(value) { this.currentValue = value; }
      get updateComplete() { return Promise.resolve(); }
      checkValidity() { return true; }
    });
    customElements.define('sp-checkbox', class extends HTMLElement {
      checked = false;
      get updateComplete() { return Promise.resolve(); }
    });
    window.open = () => { throw new Error('Reload must not reopen OAuth.'); };
  });
  await page.route('https://esm.sh/**', route => route.fulfill({
    contentType: 'text/javascript', body: 'export {};',
  }));
  await page.route('https://da.live/nx/utils/sdk.js', route => route.fulfill({
    contentType: 'text/javascript', body: 'export default Promise.resolve({});',
  }));
  await page.route('https://cdn.jsdelivr.net/**', route => route.fulfill({
    contentType: 'text/javascript', body: '',
  }));
  const calls = [];
  let deletes = 0;
  await page.route('https://acgen-jira.vjyramesh.workers.dev/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'POST, DELETE, OPTIONS',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers });
      return;
    }
    assert.equal(request.headers().authorization, `Bearer ${'d'.repeat(64)}`);
    calls.push(path);
    if (path === '/session') {
      assert.equal(request.method(), 'DELETE');
      deletes += 1;
      await route.fulfill({ headers, json: { disconnected: true } });
      return;
    }
    assert.equal(path, '/rpc');
    const body = request.postDataJSON();
    let result;
    if (body.method === 'tools/list') {
      result = {
        tools: ['getAccessibleAtlassianResources', 'getJiraIssue', 'listJiraProjects'].map(name => ({
          name, inputSchema: { properties: { cloudId: { type: 'string' } } },
        })),
      };
    } else if (body.params.name === 'getAccessibleAtlassianResources') {
      result = { structuredContent: [{ id: 'target-cloud', url: 'https://vjyramesh.atlassian.net' }] };
    } else {
      assert.equal(body.params.name, 'listJiraProjects');
      result = { structuredContent: { projects: [{ id: '1', key: 'WEB', name: 'Web' }], isLast: true } };
    }
    await route.fulfill({ headers, json: result });
  });
  await page.goto(`${origin}/setup`);
  await page.evaluate(() => {
    sessionStorage.setItem('acgen-jira-session-v1', JSON.stringify({
      origin: 'https://acgen-jira.vjyramesh.workers.dev', session: 'd'.repeat(64),
    }));
  });
  await page.goto(`${origin}/tools/acgen/index.html`);
  await page.waitForFunction(() => document.getElementById('dashboard-project')?.options.length === 2);
  assert.match(await page.locator('#jira-status').textContent(), /Session restored after reload/);
  await page.reload();
  await page.waitForFunction(() => document.getElementById('dashboard-project')?.options.length === 2);
  assert.match(await page.locator('#jira-status').textContent(), /Session restored after reload/);
  assert.equal(calls.length, 6);
  assert.ok(calls.every(path => path === '/rpc'));
  await page.locator('#jira-disconnect').evaluate(button => button.click());
  await page.waitForFunction(() => !document.getElementById('jira-connect').disabled);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('acgen-jira-session-v1')), null);
  assert.equal(deletes, 1);
  await page.reload();
  await page.locator('#app:not([inert])').waitFor();
  assert.equal(calls.length, 7);
  assert.match(await page.locator('#jira-status').textContent(), /Not connected/);
});
