const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { chromium } = require('playwright');

let quality;
before(async () => {
  const helper = await readFile(new URL('../tools/acgen/acgen-verification.js', `file://${__filename}`), 'utf8');
  const helperURL = `data:text/javascript;base64,${Buffer.from(helper).toString('base64')}`;
  const source = (await readFile(new URL('../tools/acgen/acgen-quality.js', `file://${__filename}`), 'utf8'))
    .replace('./acgen-verification.js', helperURL);
  quality = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
});

function fixture() {
  return {
    lighthouseResult: {
      finalUrl: 'https://www.adobe.com/final',
      fetchTime: '2026-12-16T12:00:00Z',
      lighthouseVersion: '13.0.0',
      categories: {
        performance: { score: 0.899, auditRefs: [{ id: 'image', weight: 5 }, { id: 'manual', weight: 0 }] },
        seo: { score: 0.784, auditRefs: [{ id: 'description', weight: 1 }, { id: 'passed', weight: 1 }] },
      },
      audits: {
        image: { title: 'Image sizing', description: 'Serve smaller images.', score: 0.5, displayValue: 'Save 200 KiB' },
        manual: { title: 'Review diagnostic', description: 'Review page rendering.', score: null, scoreDisplayMode: 'informative' },
        description: { title: '<script>Missing description</script>', description: '<img src=x onerror=alert(1)>', score: 0 },
        passed: { title: 'Passed', description: 'Passed audit.', score: 1 },
      },
      runWarnings: ['Fixture warning.'],
    },
  };
}

const params = { page: 'https://www.adobe.com/#section', device: 'mobile', target: '90', apiKey: 'fixture-key' };

test('requests live Performance and SEO categories with the chosen device and a header-only key', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = new URL(url);
    assert.equal(request.origin + request.pathname, 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
    assert.equal(request.searchParams.get('url'), 'https://www.adobe.com/');
    assert.equal(request.searchParams.get('strategy'), 'mobile');
    assert.deepEqual(request.searchParams.getAll('category'), ['performance', 'seo']);
    assert.ok(!url.includes(params.apiKey));
    assert.equal(options.headers['x-goog-api-key'], params.apiKey);
    assert.equal(options.credentials, 'omit');
    return Response.json(fixture());
  });
  const report = await quality.auditPage(params);
  assert.deepEqual(report.scores, { performance: 90, seo: 78 });
  assert.equal(report.target, 90);
  assert.equal(report.finalUrl, 'https://www.adobe.com/final');
  assert.deepEqual(report.findings.map(item => item.score), [0, 0.5, null]);
  assert.deepEqual(report.warnings, ['Fixture warning.']);
});

test('rejects invalid URLs/devices/targets before sending data and supports target boundaries', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json(fixture()));
  for (const page of ['invalid', 'javascript:alert(1)', 'http://www.adobe.com/', 'https://user:pass@www.adobe.com/',
    'https://127.0.0.1/', 'https://[::1]/', 'https://localhost/', 'https://service.internal/']) {
    await assert.rejects(quality.auditPage({ ...params, page }), /public HTTPS/);
  }
  for (const target of ['', '-1', '101', '1.5', 'Infinity']) {
    await assert.rejects(quality.auditPage({ ...params, target }), /whole-number/);
  }
  await assert.rejects(quality.auditPage({ ...params, device: 'tablet' }), /Mobile or Desktop/);
  assert.equal(fetchMock.mock.callCount(), 0);
  for (const target of ['0', '100']) {
    assert.equal((await quality.auditPage({ ...params, target, device: 'desktop', apiKey: '' })).target, Number(target));
  }
  assert.deepEqual(fetchMock.mock.calls[0].arguments[1].headers, {});
});

test('fails explicitly on runtime, missing category, null score, missing audit and provider errors', async (t) => {
  const options = { url: params.page, device: 'mobile', target: 90 };
  for (const mutate of [
    result => { result.runtimeError = { code: 'NO_FCP' }; },
    result => { delete result.categories.seo; },
    result => { result.categories.seo.score = null; },
    result => { result.categories.performance.score = 1.01; },
    result => { delete result.audits.image; },
    result => { result.fetchTime = ''; },
  ]) {
    const payload = fixture();
    mutate(payload.lighthouseResult);
    assert.throws(() => quality.qualityReport(payload, options), /No scores/);
  }
  for (const status of [400, 403, 429, 500]) {
    t.mock.method(globalThis, 'fetch', async () => new Response('private-provider-data', { status }));
    await assert.rejects(quality.auditPage(params), error => {
      assert.match(error.message, new RegExp(String(status)));
      assert.ok(!error.message.includes('private-provider-data'));
      return true;
    });
  }
  t.mock.method(globalThis, 'fetch', async () => new Response('not JSON'));
  await assert.rejects(quality.auditPage(params), /unreadable JSON/);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('private-network-details'); });
  await assert.rejects(quality.auditPage(params), /Could not reach PageSpeed/);
  const controller = new AbortController();
  controller.abort();
  t.mock.method(globalThis, 'fetch', async (url, options) => options.signal.throwIfAborted());
  await assert.rejects(quality.auditPage({ ...params, signal: controller.signal }), { name: 'AbortError' });
});

test('review workspace runs quality audits without Jira, invalidates stale reports, and handles failures/cancellation', async (t) => {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (!/^\/(tools\/acgen\/[\w.-]+|scripts\/jira-mcp.js)$/.test(path)) {
      response.writeHead(404).end();
      return;
    }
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
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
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
  });
  await page.route('https://esm.sh/**', route => route.fulfill({ contentType: 'text/javascript', body: 'export {};' }));
  await page.route('https://da.live/**', route => route.fulfill({
    contentType: 'text/javascript', body: 'export default Promise.resolve({});',
  }));
  let mode = 'success';
  let requests = 0;
  await page.route('https://www.googleapis.com/**', async (route) => {
    requests += 1;
    if (mode === 'quota') {
      await route.fulfill({ status: 429, json: { error: 'private-provider-details' } });
      return;
    }
    await route.fulfill({ json: fixture() });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/tools/acgen/index.html`);
  await page.locator('#app:not([inert])').waitFor();
  assert.equal(await page.locator('#create-dialog, #open-create, #meeting-file').count(), 0);
  await page.locator('[data-workspace="quality"]').evaluate(button => button.click());
  await page.evaluate(() => {
    document.getElementById('quality-page').value = 'https://www.adobe.com/';
    document.getElementById('quality-run').click();
  });
  assert.equal(requests, 0);
  assert.match(await page.locator('#error').textContent(), /Confirm permission/);
  async function run() {
    await page.evaluate(() => {
      document.getElementById('quality-consent').checked = true;
      document.getElementById('quality-run').click();
    });
  }
  await run();
  await page.locator('#quality-report:not([hidden])').waitFor();
  assert.equal(await page.locator('#quality-performance').textContent(), '90');
  assert.equal(await page.locator('#quality-seo').textContent(), '78');
  assert.equal(await page.locator('#quality-performance-target').textContent(), 'Meets target 90');
  assert.equal(await page.locator('#quality-seo-target').textContent(), 'Below target 90');
  assert.match(await page.locator('#quality-run-context').textContent(), /mobile.*2026-12-16.*13.0.0/);
  assert.equal(await page.locator('#quality-findings script, #quality-findings img').count(), 0);
  assert.match(await page.locator('#quality-findings').textContent(), /<script>Missing description/);
  await page.setViewportSize({ width: 390, height: 844 });
  const priority = await page.locator('#quality-findings .priority-label').first().boundingBox();
  assert.ok(priority.height < 60, 'Mobile audit labels must not collapse to one character per line.');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.selectOption('#audit-device', 'desktop');
  assert.equal(await page.locator('#quality-report').isHidden(), true);
  assert.equal(await page.locator('#quality-consent').evaluate(field => field.checked), false);
  mode = 'quota';
  await run();
  await page.waitForFunction(() => document.getElementById('quality-status').textContent.includes('failed'));
  assert.equal(await page.locator('#quality-report').isHidden(), true);
  assert.match(await page.locator('#error').textContent(), /quota or rate limit/);
  await page.evaluate(() => {
    window.fetch = (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
  });
  await run();
  assert.equal(await page.locator('#open-settings').evaluate(button => button.disabled), true);
  await page.locator('#quality-cancel').evaluate(button => button.click());
  await page.waitForFunction(() => document.getElementById('quality-status').textContent.includes('cancelled'));
  assert.equal(await page.locator('#quality-report').isHidden(), true);
  assert.equal(await page.locator('#open-settings').evaluate(button => button.disabled), false);
  await page.evaluate(() => {
    document.getElementById('quality-api-key').value = 'fixture-key';
    document.getElementById('quality-clear').click();
  });
  assert.equal(await page.locator('#quality-api-key').evaluate(field => field.value), '');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
});
