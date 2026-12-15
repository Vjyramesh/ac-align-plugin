const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { chromium } = require('playwright');

let core;
let frontend;
before(async () => {
  core = await import('../worker/verification-core.js');
  const source = await readFile(new URL('../tools/acgen/acgen-verification.js', `file://${__filename}`), 'utf8');
  frontend = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
});

test('uses the current DA document preview and rejects unsafe page destinations', () => {
  assert.equal(frontend.daPageURL({ org: 'owner', repo: 'site', path: '/products/index.html' }),
    'https://main--site--owner.aem.page/products/');
  assert.equal(frontend.daPageURL({ org: 'owner', repo: 'site', path: '/article.html' }),
    'https://main--site--owner.aem.page/article');
  assert.equal(frontend.daPageURL(undefined), '');
  assert.equal(frontend.daPageURL({ path: '/page' }), '');
  assert.equal(frontend.daPageURL({ org: 'owner', repo: 'site', path: '//other.example/' }), '');
  const allowed = new Set(['https://preview.example']);
  assert.equal(core.pageURL('https://preview.example/page#section', allowed), 'https://preview.example/page');
  for (const url of ['file:///etc/hosts', 'https://user:pass@preview.example/', 'http://169.254.169.254/',
    'https://preview.example.attacker.test/', 'http://127.0.0.1:4318/']) {
    assert.throws(() => core.pageURL(url, allowed), /origin is not allowed/);
  }
  assert.throws(() => frontend.verificationURL('javascript:alert(1)'), /HTTP/);
});

test('requires verbatim unique ACs and a complete evidence-backed result before calculating a score', () => {
  const criteria = ['Heading exists.', 'Footer exists.', 'Tab opens details.', 'Only owners can edit.'];
  const plan = core.validatePlan({
    criteria: criteria.map((criterion) => ({ criterion })), actions: [],
  }, criteria.join('\n'));
  const findings = ['met', 'missing', 'incorrect', 'unverifiable'].map((status, index) => ({
    id: index + 1, status, evidence: 'Observed evidence.', evidenceIds: ['E1'], recommendation: '',
  }));
  const report = core.scoreReport(plan, { findings }, [{ id: 'E1' }]);
  assert.equal(report.score, 25);
  assert.deepEqual(report.counts, { met: 1, missing: 1, incorrect: 1, unverifiable: 1 });
  assert.throws(() => core.scoreReport(plan, { findings: findings.slice(1) }, [{ id: 'E1' }]), /every extracted AC/);
  assert.throws(() => core.scoreReport(plan, {
    findings: findings.map((item) => ({ ...item, id: 1 })),
  }, [{ id: 'E1' }]), /invalid or unreferenced/);
  assert.throws(() => core.scoreReport(plan, { findings }, [{ id: 'E2' }]), /invalid or unreferenced/);
  assert.throws(() => core.validatePlan({ criteria: [{ criterion: 'Invented.' }], actions: [] }, criteria.join('\n')), /not quoted/);
  assert.throws(() => core.validatePlan({ criteria: [], actions: [] }, ''), /No usable AC plan/);
});

test('model failures do not produce success-shaped verification responses', async (t) => {
  const options = { apiKey: 'fixture-key', model: 'fixture-model', signal: AbortSignal.timeout(10000) };
  const responses = [
    new Response('private provider details', { status: 429 }),
    Response.json({ candidates: [{ finishReason: 'MAX_TOKENS' }] }),
    Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'not JSON' }] } }] }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (const expected of [/failed \(429\)/, /did not complete/, /invalid verification JSON/]) {
    await assert.rejects(core.geminiJSON(options, 'Test', {}), expected);
  }
});

test('captures real desktop/mobile pages and safe interactions while blocking writes and cross-origin requests', async (t) => {
  let writes = 0;
  const server = createServer((request, response) => {
    if (request.method === 'POST') writes += 1;
    response.setHeader('Content-Type', 'text/html');
    response.end(`<!doctype html><h1>Expense reports</h1>
      <details><summary id="details">Show details</summary><p>Approval details</p></details>
      <form><button id="submit" type="submit">Submit expense</button></form>
      <script>fetch('/write', { method: 'POST' }).catch(() => {});
      fetch('https://not-allowed.invalid/track').catch(() => {});</script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let calls = 0;
  const report = await core.verifyPage({
    url: `${origin}/page`, apiKey: 'fixture-key', model: 'fixture-model',
    description: 'Shows expense reports. Details open when selected.',
  }, {
    allowedOrigins: new Set([origin]),
    signal: AbortSignal.timeout(30000),
    launch: () => chromium.launch(),
    modelRequest: async (options, prompt, schema, images) => {
      calls += 1;
      assert.equal(options.apiKey, 'fixture-key');
      assert.ok(images.every((image) => Buffer.from(image, 'base64')[0] === 0xff));
      if (calls === 1) {
        assert.equal(images.length, 1);
        return {
          criteria: [{ criterion: 'Shows expense reports.' }, { criterion: 'Details open when selected.' }],
          actions: [
            { type: 'click', selector: '#details', purpose: 'Open details' },
            { type: 'click', selector: '#submit', purpose: 'Try forbidden submit' },
          ],
        };
      }
      const data = JSON.parse(prompt);
      assert.equal(images.length, 4);
      assert.ok(data.evidence[2].html.includes('<details open="">'));
      assert.match(data.evidence[3].label, /Check not completed/);
      assert.ok(data.blockedRequests >= 2);
      return {
        findings: [1, 2].map((id) => ({
          id, status: 'met', evidence: 'Observed fixture heading and expanded details.',
          evidenceIds: [id === 1 ? 'E1' : 'E3'], recommendation: '',
        })),
      };
    },
  });
  assert.equal(writes, 0);
  assert.equal(report.score, 100);
  assert.deepEqual(report.captures.map((item) => item.viewport.width), [1440, 390, 1440, 1440]);
  assert.ok(report.captures.every((capture) => capture.screenshot && !('html' in capture) && !('text' in capture)));
});

test('cancellation closes the browser and never returns a score', async (t) => {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end('<!doctype html><h1>Cancellation fixture</h1>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const controller = new AbortController();
  let browser;
  await assert.rejects(core.verifyPage({
    url: origin, description: 'Shows a heading.', apiKey: 'fixture-key', model: 'fixture-model',
  }, {
    allowedOrigins: new Set([origin]),
    signal: controller.signal,
    launch: async () => { browser = await chromium.launch(); return browser; },
    modelRequest: async () => { controller.abort(); controller.signal.throwIfAborted(); },
  }), { name: 'AbortError' });
  assert.equal(browser.isConnected(), false);
});

test('verification UI submits the selected live issue, renders grouped results, and clears stale evidence', async (t) => {
  const index = await readFile(new URL('../tools/acgen/index.html', `file://${__filename}`), 'utf8');
  const source = await readFile(new URL('../tools/acgen/acgen-verification.js', `file://${__filename}`), 'utf8');
  const server = createServer((request, response) => {
    if (request.url === '/module.js') {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(source);
    } else {
      response.setHeader('Content-Type', 'text/html');
      response.end(index.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, ''));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://worker.example/verify', async (route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204 });
      return;
    }
    const input = route.request().postDataJSON();
    if (input.url === 'https://other.example/') {
      await route.fulfill({ status: 422, json: { error: 'Fixture model failure.' } });
      return;
    }
    assert.equal(input.description, 'Latest selected issue AC.');
    assert.equal(input.url, 'https://main--site--owner.aem.page/page');
    await route.fulfill({
      json: {
        score: 50, url: input.url, checkedAt: '2026-12-15T00:00:00Z', blockedRequests: 0,
        findings: ['met', 'incorrect'].map((status, index) => ({
          id: index + 1, criterion: `<script>Criterion ${index + 1}</script>`,
          status, evidence: 'Captured browser evidence.', evidenceIds: ['E1'], recommendation: 'Review.',
        })),
        captures: [{ id: 'E1', label: 'Desktop full page', viewport: { width: 1440, height: 900 }, screenshot: '/9j/2Q==' }],
      },
    });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.evaluate(async () => {
    const { default: init } = await import('/module.js');
    document.getElementById('app').inert = false;
    document.getElementById('verification-view').hidden = false;
    const module = init({
      getSelectedIssue: () => ({ key: 'WEB-42', description: 'Old AC', updated: 'earlier' }),
      getConnection: () => ({
        getIssue: async (key) => {
          if (key !== 'WEB-42') throw new Error('Wrong selected issue');
          return { key, description: 'Latest selected issue AC.' };
        },
        verifyPage: async (input, signal) => {
          const response = await fetch('https://worker.example/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
            signal,
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error);
          return result;
        },
        cancelVerification: async () => ({ cancelled: true }),
      }),
      getDAContext: () => ({ org: 'owner', repo: 'site', path: '/page.html' }),
      onBusy: () => {},
      showError: (message) => { document.getElementById('error').textContent = message; },
    });
    module.refreshContext();
    document.getElementById('verification-api-key').value = 'fixture';
    document.getElementById('verification-model').value = 'fixture-model';
    document.getElementById('verification-consent').checked = true;
    document.getElementById('verification-run').click();
  });
  await page.locator('#verification-report:not([hidden])').waitFor();
  assert.equal(await page.locator('#verification-score').textContent(), '50');
  assert.equal(await page.locator('#verification-met li').count(), 1);
  assert.match(await page.locator('#verification-incorrect').textContent(), /Criterion 2/);
  assert.equal(await page.locator('#verification-report script').count(), 0);
  await page.evaluate(() => {
    const field = document.getElementById('verification-page');
    field.value = 'https://other.example/';
    field.dispatchEvent(new Event('input'));
  });
  assert.equal(await page.locator('#verification-report').getAttribute('hidden'), '');
  assert.equal(await page.locator('#verification-captures img').count(), 0);
  await page.evaluate(() => {
    document.getElementById('verification-consent').checked = true;
    document.getElementById('verification-run').click();
  });
  await page.waitForFunction(() => document.getElementById('verification-status').textContent.includes('Verification failed'));
  assert.match(await page.locator('#error').textContent(), /Fixture model failure/);
  assert.equal(await page.locator('#verification-report').getAttribute('hidden'), '');
});
