const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { chromium } = require('playwright');

test('browser audit UI requires authorization and consent, shows real rule/SEO evidence, and clears stale reports', async (t) => {
  const resources = await Promise.all(['index.html', 'acgen-site-audit.js', 'acgen-verification.js', 'acgen.css']
    .map(name => readFile(new URL(`../tools/acgen/${name}`, `file://${__filename}`), 'utf8')));
  const server = createServer((request, response) => {
    const index = ['/', '/module.js', '/acgen-verification.js', '/acgen.css'].indexOf(request.url);
    if (index < 0) return response.writeHead(404).end();
    response.setHeader('Content-Type', index === 0 ? 'text/html' : index === 3 ? 'text/css' : 'text/javascript');
    response.end(index === 0 ? resources[0].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '') : resources[index]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    customElements.define('sp-textfield', class extends HTMLElement {
      get value() { return this.currentValue ?? ''; }
      set value(value) { this.currentValue = value; }
    });
    customElements.define('sp-checkbox', class extends HTMLElement { checked = false; });
  });
  let requests = 0;
  let mode = 'success';
  await page.route('https://worker.example/site-audit', async (route) => {
    requests += 1;
    const body = route.request().postDataJSON();
    assert.equal(body.maxPages, 10);
    assert.equal(body.url, 'https://www.adobe.com/');
    assert.match(body.requestId, /^[a-f\d-]{36}$/);
    if (mode === 'quota') {
      await route.fulfill({ status: 429, json: { error: 'Shared daily verification limit reached.' } });
      return;
    }
    await route.fulfill({ json: {
      url: body.url, checkedAt: '2026-12-17T00:00:00Z', blockedRequests: 2,
      accessibility: ['desktop', 'tablet', 'mobile'].map((id, index) => ({
        id, label: id, width: [1440, 768, 390][index], height: [900, 1024, 844][index],
        status: id === 'mobile' ? 'error' : 'complete', error: 'Fixture page failed to load.',
        passes: 12, inapplicable: 10,
        violations: [{
          id: 'image-alt', impact: 'critical', help: 'Images need alternative text',
          description: 'Describe meaningful images.', helpUrl: 'https://dequeuniversity.com/rules/axe/4.14/image-alt',
          tags: ['wcag2a', 'wcag111'], nodeCount: 1, truncated: false,
          nodes: [{ target: ['#image'], html: '<img src=x onerror=alert(1)>', failureSummary: 'Add meaningful alternative text.' }],
        }],
        incomplete: [],
      })),
      seo: {
        status: 'partial', maxPages: 10, limitReached: false,
        warnings: ['Crawl budget reached; some pages remain uninspected.'],
        pages: [{
          url: 'https://www.adobe.com/', status: 200, title: '<script>Title</script>', description: '',
          findings: [{
            id: 'description', priority: 'medium', title: 'Missing meta description',
            evidence: 'meta[name=description] absent', fix: 'Write a page-specific summary.',
            retest: 'Recrawl and inspect the rendered head.',
          }],
        }],
        skipped: [{ url: 'https://www.adobe.com/private', reason: 'robots.txt exclusion' }],
        duplicates: [{ field: 'title', value: 'Shared title', urls: ['https://www.adobe.com/a', 'https://www.adobe.com/b'] }],
      },
    } });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(async () => {
    const { default: init } = await import('/module.js');
    document.getElementById('app').inert = false;
    document.getElementById('quality-view').hidden = false;
    window.authorized = false;
    init({
      getConnection: () => window.authorized ? {
        auditSite: async (body, signal) => {
          const response = await fetch('https://worker.example/site-audit', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal,
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error);
          return result;
        },
        cancelVerification: async () => {
          window.cancelled = (window.cancelled || 0) + 1;
          return { cancelled: true };
        },
      } : undefined,
      getDAContext: () => undefined,
      onBusy: () => {},
      showError: text => { document.getElementById('error').textContent = text; },
    });
    document.getElementById('site-audit-page').value = 'https://www.adobe.com/';
    document.getElementById('site-audit-run').click();
  });
  assert.match(await page.locator('#error').textContent(), /Confirm permission/);
  await page.evaluate(() => {
    document.getElementById('site-audit-consent').checked = true;
    document.getElementById('site-audit-run').click();
  });
  assert.match(await page.locator('#error').textContent(), /Connect Jira/);
  assert.equal(requests, 0);
  async function run() {
    await page.evaluate(() => {
      window.authorized = true;
      document.getElementById('site-audit-consent').checked = true;
      document.getElementById('site-audit-run').click();
    });
  }
  await run();
  await page.locator('#site-audit-report:not([hidden])').waitFor();
  assert.equal(await page.locator('#site-audit-accessibility > section').count(), 3);
  assert.match(await page.locator('#site-audit-accessibility').textContent(), /wcag111/);
  assert.match(await page.locator('#site-audit-accessibility').textContent(), /Could not audit/);
  assert.match(await page.locator('#site-audit-seo').textContent(), /Crawl: partial/);
  assert.match(await page.locator('#site-audit-seo').textContent(), /Recommended fix: Write/);
  assert.match(await page.locator('#site-audit-seo').textContent(), /Retest: Recrawl/);
  assert.match(await page.locator('#site-audit-seo').textContent(), /Duplicate title/);
  assert.match(await page.locator('#site-audit-seo').textContent(), /robots.txt exclusion/);
  assert.equal(await page.locator('#site-audit-report script, #site-audit-report img').count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.evaluate(() => {
    document.getElementById('site-audit-page').dispatchEvent(new Event('input'));
  });
  assert.equal(await page.locator('#site-audit-report').isHidden(), true);
  assert.equal(await page.locator('#site-audit-consent').evaluate(field => field.checked), false);
  mode = 'quota';
  await run();
  await page.waitForFunction(() => document.getElementById('site-audit-status').textContent.includes('failed'));
  assert.match(await page.locator('#site-audit-status').textContent(), /Shared daily/);
  assert.equal(await page.locator('#site-audit-report').isHidden(), true);
  await page.evaluate(() => {
    window.fetch = (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
  });
  await run();
  await page.locator('#site-audit-cancel').evaluate(button => button.click());
  await page.waitForFunction(() => document.getElementById('site-audit-status').textContent.includes('cancelled'));
  assert.equal(await page.evaluate(() => window.cancelled), 1);
  assert.equal(await page.locator('#site-audit-report').isHidden(), true);
  assert.deepEqual(errors, []);
});
