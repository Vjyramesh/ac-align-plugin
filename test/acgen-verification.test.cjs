const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { chromium } = require('playwright');

let core;
let frontend;
const viewportIds = ['desktop', 'tablet', 'mobile'];
const matrixPlan = (criteria, actions) => ({
  criteria: criteria.map((criterion) => ({
    viewportIds, requiresInteraction: false, ...criterion,
  })),
  runs: viewportIds.map((viewportId) => ({
    viewportId,
    actions: actions.map((action) => ({ ...action, criterionIds: action.criterionIds || [1] })),
  })),
});
const matrixResult = (findings, evidence) => ({
  viewportReports: viewportIds.map((viewportId) => ({
    viewportId,
    findings: findings.map((finding) => ({
      ...finding,
      evidenceIds: evidence.filter((capture) => capture.viewportId === viewportId)
        .map((capture) => capture.id),
    })),
  })),
});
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

test('validates bounded interaction sequences and rejects unsupported keys, sizes, and assertions', () => {
  const plan = (action) => ({ criteria: [{ criterion: 'Menu works.' }], actions: [action] });
  const viewport = { type: 'viewport', selector: '', purpose: 'Mobile', width: 390, height: 844 };
  assert.equal(core.validatePlan(plan(viewport), 'Menu works.').actions[0].width, 390);
  for (const action of [
    { ...viewport, width: 0 },
    { ...viewport, height: 2000 },
    { type: 'scroll', selector: 'body', purpose: 'Scroll', deltaY: 1001 },
    { type: 'press', selector: '', purpose: 'Submit', key: 'Enter' },
    { type: 'click', selector: '#menu', purpose: 'Open', checks: [
      { selector: 'body', property: 'javascript', expected: 'true' },
    ] },
  ]) assert.throws(() => core.validatePlan(plan(action), 'Menu works.'), /unsupported/);
  assert.throws(() => core.validatePlan({
    criteria: [{ criterion: 'Menu works.' }], actions: Array(25).fill(viewport),
  }, 'Menu works.'), /24 interaction steps/);
  const matrix = matrixPlan([{ criterion: 'Menu works.' }], [viewport]);
  core.validateMatrixPlan(matrix, 'Menu works.');
  assert.throws(() => core.validateMatrixPlan({
    ...matrix, runs: matrix.runs.slice(1),
  }, 'Menu works.'), /unique desktop/);
  assert.throws(() => core.validateMatrixPlan({
    ...matrix, runs: matrix.runs.map((run) => ({ ...run, actions: [viewport] })),
  }, 'Menu works.'), /reference valid/);
});

test('scores all applicable viewports conservatively and rejects false-positive or cross-viewport evidence', () => {
  const plan = matrixPlan([
    { criterion: 'Menu works.' },
    { criterion: 'Desktop layout.', viewportIds: ['desktop'] },
  ], []);
  const captures = viewportIds.map((viewportId, index) => ({
    id: `E${index + 1}`, viewportId, assertions: [], action: null,
  }));
  const findings = plan.criteria.map(({ criterion }, index) => ({
    id: index + 1, status: 'met', evidence: criterion, evidenceIds: [], recommendation: '',
  }));
  const result = matrixResult(findings, captures);
  result.viewportReports[1].findings[0].status = 'incorrect';
  result.viewportReports[1].findings[1].status = 'not_applicable';
  result.viewportReports[2].findings[1].status = 'not_applicable';
  const report = core.scoreMatrixReport(plan, result, captures);
  assert.equal(report.score, 50);
  assert.deepEqual(report.viewportReports.map((item) => item.score), [100, 0, 100]);
  assert.equal(report.findings[0].status, 'incorrect');
  assert.equal(report.findings[1].status, 'met');
  assert.throws(() => core.scoreMatrixReport(plan, {
    viewportReports: result.viewportReports.slice(1),
  }, captures), /all three viewports/);
  const wrongEvidence = structuredClone(result);
  wrongEvidence.viewportReports[1].findings[0].evidenceIds = ['E1'];
  assert.throws(() => core.scoreMatrixReport(plan, wrongEvidence, captures), /unreferenced evidence/);
  const passing = matrixResult(findings, captures);
  passing.viewportReports[1].findings[1].status = 'not_applicable';
  passing.viewportReports[2].findings[1].status = 'not_applicable';
  for (const observation of [false, null]) {
    const contradicted = captures.map((capture) => ({
      ...capture, action: { criterionIds: [1] }, assertions: [{ passed: observation }],
    }));
    assert.throws(() => core.scoreMatrixReport(plan, passing, contradicted), /failed or incomplete/);
  }
  const desktopPlan = matrixPlan([{ criterion: 'Desktop only.', viewportIds: ['desktop'] }], []);
  const desktopResult = matrixResult([findings[0]], captures);
  desktopResult.viewportReports[1].findings[0].status = 'not_applicable';
  desktopResult.viewportReports[2].findings[0].status = 'not_applicable';
  assert.equal(core.scoreMatrixReport(desktopPlan, desktopResult, captures).viewportReports[1].score, null);
  const interactivePlan = matrixPlan([{ criterion: 'Menu works.', requiresInteraction: true }], []);
  assert.throws(() => core.scoreMatrixReport(interactivePlan,
    matrixResult([findings[0]], captures), captures), /without measured/);
  const inconsistent = matrixResult(findings, captures);
  inconsistent.viewportReports[0].findings[0].status = 'not_applicable';
  assert.throws(() => core.scoreMatrixReport(plan, inconsistent, captures), /applicability/);
});

test('captures complete mobile, dropdown, keyboard, focus, resize and opted-in link sequences on the boilerplate header', async (t) => {
  const header = await readFile(new URL('../blocks/header/header.js', `file://${__filename}`), 'utf8');
  const css = await readFile(new URL('../blocks/header/header.css', `file://${__filename}`), 'utf8');
  const nav = `<div><div class="default-content-wrapper"><a href="/">Brand</a></div></div>
    <div><div class="default-content-wrapper"><ul>
      <li>Products<ul><li><a href="/destination">Product</a></li></ul></li>
      <li>Services<ul><li><a href="/destination">Service</a></li></ul></li>
    </ul></div></div><div><a id="destination" href="/destination">Contact</a></div>`;
  const server = createServer((request, response) => {
    const resources = {
      '/blocks/header/header.js': header,
      '/scripts/aem.js': 'export const getMetadata = () => "";',
      '/blocks/fragment/fragment.js': `export async function loadFragment() {
        const main = document.createElement('main');
        main.innerHTML = await (await fetch('/nav.plain.html')).text();
        return main;
      }`,
      '/nav.plain.html': nav,
    };
    if (request.url in resources) {
      response.setHeader('Content-Type', request.url.endsWith('.js') ? 'text/javascript' : 'text/html');
      response.end(resources[request.url]);
      return;
    }
    response.setHeader('Content-Type', 'text/html');
    response.end(request.url === '/destination' ? '<!doctype html><h1>Destination</h1>'
      : `<!doctype html><style>:root { --nav-height: 64px; --background-color: white; }
        body { overflow-y: auto; } main { height: 2000px; } ${css}</style>
        <button id="outside" type="button">Before navigation</button>
        <header><div class="header"></div></header><main>Content</main>
        <script type="module">
          import decorate from '/blocks/header/header.js';
          await decorate(document.querySelector('.header'));
        </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const hamburger = '.nav-hamburger button';
  const first = '.nav-drop:nth-child(1) > button';
  const second = '.nav-drop:nth-child(2) > button';
  const check = (selector, property, expected) => ({ selector, property, expected });
  const closed = [
    check('#nav', 'aria-expanded', 'false'),
    check(hamburger, 'aria-label', 'Open navigation'),
    check('body', 'overflow-y', 'auto'),
  ];
  const step = (type, selector, purpose, checks = []) => ({ type, selector, purpose, checks });
  const size = (width, checks = []) => ({
    ...step('viewport', '', `Resize to ${width}`, checks), width, height: 844,
  });
  const scroll = (deltaY, expected) => ({
    ...step('scroll', 'body', 'Measure background scrolling', [
      check('body', 'scroll-y', expected),
    ]),
    deltaY,
  });
  const actions = [
    size(390),
    step('click', hamburger, 'Open mobile menu', [
      check('#nav', 'aria-expanded', 'true'),
      check(hamburger, 'aria-label', 'Close navigation'),
      check('body', 'overflow-y', 'hidden'),
    ]),
    scroll(400, '0'),
    step('click', hamburger, 'Close mobile menu', closed),
    scroll(400, '400'),
    scroll(-400, '0'),
    step('click', hamburger, 'Reopen for Escape'),
    { ...step('press', '', 'Escape closes mobile and returns focus',
      [...closed, check(hamburger, 'focused', 'true')]), key: 'Escape' },
    step('click', hamburger, 'Reopen for keyboard focus leaving'),
    { ...step('press', '', 'Tab out closes mobile',
      [...closed, check('#outside', 'focused', 'true')]), key: 'Shift+Tab' },
    step('click', hamburger, 'Open before breakpoint resize'),
    size(900, [check('.nav-sections', 'visible', 'true'), check('body', 'overflow-y', 'auto')]),
    size(899, closed),
    size(1440),
    step('click', first, 'Open first dropdown', [check(first, 'aria-expanded', 'true')]),
    step('click', second, 'Open second and close first', [
      check(first, 'aria-expanded', 'false'), check(second, 'aria-expanded', 'true'),
    ]),
    { ...step('press', '', 'Escape closes desktop and returns focus', [
      check(second, 'aria-expanded', 'false'), check(second, 'focused', 'true'),
    ]), key: 'Escape' },
    step('click', first, 'Reopen desktop dropdown'),
    step('focus', '#outside', 'Focus leaves desktop navigation', [
      check(first, 'aria-expanded', 'false'), check('#outside', 'focused', 'true'),
    ]),
    step('navigate', '#destination', 'Follow authored destination', [
      check('body', 'url', `${origin}/destination`),
    ]),
  ];
  let calls = 0;
  const report = await core.verifyPage({
    url: `${origin}/page`, apiKey: 'fixture-key', model: 'fixture-model',
    description: 'Header interactions work.', allowNavigation: true,
  }, {
    allowedOrigins: new Set([origin]), signal: AbortSignal.timeout(30000),
    launch: () => chromium.launch(),
    modelRequest: async (options, prompt) => {
      calls += 1;
      if (calls === 1) {
        assert.match(JSON.parse(prompt).task, /Navigation is opted in/);
        assert.deepEqual(JSON.parse(prompt).evidence.map((capture) => capture.viewportId), viewportIds);
        const plan = matrixPlan([{
          criterion: 'Header interactions work.', requiresInteraction: true,
        }], []);
        plan.runs[0].actions = actions.map((action) => ({ ...action, criterionIds: [1] }));
        for (const run of plan.runs.slice(1)) {
          run.actions = [...actions.slice(1, 10), actions.at(-1)]
            .map((action) => ({ ...action, criterionIds: [1] }));
        }
        return plan;
      }
      const { evidence } = JSON.parse(prompt);
      assert.equal(evidence.length, actions.length + 23);
      for (const capture of evidence.slice(3)) {
        assert.equal(capture.actionError, null, capture.label);
        for (const assertion of capture.assertions) {
          assert.equal(assertion.passed, true, JSON.stringify({ label: capture.label, assertion }));
        }
      }
      assert.equal(evidence.at(-1).assertions[0].passed, true);
      assert.equal(evidence.at(-1).navigationResponse.ok, true);
      assert.equal(evidence.at(-1).navigationResponse.url, `${origin}/destination`);
      assert.ok(evidence[4].state.expanded.some((item) => item.id === 'nav' && item.expanded === 'true'));
      assert.equal(evidence[4].state.bodyOverflowY, 'hidden');
      for (const viewportId of ['tablet', 'mobile']) {
        const initial = evidence.find((capture) => capture.viewportId === viewportId && !capture.action);
        assert.equal(initial.state.bodyOverflowY, 'auto');
        assert.ok(evidence.some((capture) => capture.viewportId === viewportId
          && capture.action?.purpose === 'Open mobile menu'
          && capture.state.bodyOverflowY === 'hidden'));
      }
      return matrixResult([{
        id: 1, status: 'met', evidence: 'Fixture sequence captured.',
        evidenceIds: ['E4'], recommendation: '',
      }], evidence);
    },
  });
  assert.equal(report.url, `${origin}/page`);
  assert.deepEqual(report.viewportReports.map((item) => item.score), [100, 100, 100]);
  assert.ok(report.captures[4].assertions.every((item) => item.passed));
});

test('keeps navigation opt-in and rejects unsafe browser targets and keyboard actions', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<button id="menu" type="button" aria-controls="nav">Menu</button>
    <div id="nav"></div><form><button id="submit">Submit</button></form>
    <a id="offsite" href="https://offsite.example/">Offsite</a>
    <a id="download" href="https://site.example/file" download>Download</a>
    <a id="window" href="https://site.example/page" target="_blank">Window</a>
    <a id="credentials" href="https://user:pass@site.example/page">Credentials</a>`);
  await core.safeInteraction(page, { type: 'click', selector: '#menu' });
  await assert.rejects(core.safeInteraction(page, { type: 'press', key: 'Enter' }), /Unsupported/);
  await assert.rejects(core.safeInteraction(page, { type: 'navigate', selector: '#offsite' }), /explicit permission/);
  for (const selector of ['#offsite', '#download', '#window', '#credentials']) {
    await assert.rejects(core.safeInteraction(page, { type: 'navigate', selector }, {
      allowNavigation: true, origin: 'https://site.example',
    }), /not allowed|Only same-origin/);
  }
  await assert.rejects(core.safeInteraction(page, { type: 'focus', selector: '#submit' }), /Only safe/);
  await assert.rejects(core.safeInteraction(page, { type: 'click', selector: '#submit' }), /Only safe/);
});

test('captures real desktop/mobile pages and safe interactions while blocking writes and cross-origin requests', async (t) => {
  let writes = 0;
  const server = createServer((request, response) => {
    if (request.method === 'POST') writes += 1;
    response.setHeader('Content-Type', 'text/html');
    response.end(`<!doctype html><h1>Expense reports</h1>
      <details><summary id="details">Show details</summary><p>Approval details</p></details>
      <p id="visits"></p>
      <form><button id="submit" type="submit">Submit expense</button></form>
      <script>
      const visits = Number(localStorage.getItem('visits') || 0) + 1;
      localStorage.setItem('visits', visits);
      document.getElementById('visits').textContent = 'Session visits: ' + visits;
      fetch('/write', { method: 'POST' }).catch(() => {});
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
        assert.equal(images.length, 3);
        for (const capture of JSON.parse(prompt).evidence) {
          assert.match(capture.text, /Session visits: 1/);
        }
        return matrixPlan(
          [{ criterion: 'Shows expense reports.' }, { criterion: 'Details open when selected.' }],
          [
            { type: 'click', selector: '#details', purpose: 'Open details', criterionIds: [2] },
            { type: 'click', selector: '#submit', purpose: 'Try forbidden submit', criterionIds: [2] },
          ],
        );
      }
      const data = JSON.parse(prompt);
      assert.equal(images.length, 9);
      assert.ok(data.evidence[3].html.includes('<details open="">'));
      assert.match(data.evidence[4].label, /check not completed/);
      assert.ok(data.blockedRequests >= 2);
      return matrixResult([1, 2].map((id) => ({
        id, status: id === 1 ? 'met' : 'unverifiable',
        evidence: 'Observed heading; submit interaction blocked.',
        evidenceIds: [], recommendation: '',
      })), data.evidence);
    },
  });
  assert.equal(writes, 0);
  assert.equal(report.score, 50);
  assert.deepEqual(report.captures.map((item) => item.viewport.width),
    [1440, 768, 390, 1440, 1440, 768, 768, 390, 390]);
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
      await route.fulfill({
        status: 429,
        json: { error: 'The shared daily verification limit has been reached. Try again after midnight UTC.' },
      });
      return;
    }
    assert.equal(input.description, 'Latest selected issue AC.');
    assert.equal(input.url, 'https://main--site--owner.aem.page/page');
    assert.equal(input.allowNavigation, true);
    await route.fulfill({
      json: {
        score: 50, url: input.url, checkedAt: '2026-12-15T00:00:00Z', blockedRequests: 0,
        findings: ['met', 'incorrect'].map((status, index) => ({
          id: index + 1, criterion: `<script>Criterion ${index + 1}</script>`,
          status, evidence: 'Captured browser evidence.', evidenceIds: ['E1'], recommendation: 'Review.',
        })),
        viewportReports: viewportIds.map((id, index) => ({
          id, label: ['Desktop', 'Tablet', 'Mobile'][index],
          width: [1440, 768, 390][index], height: [900, 1024, 844][index],
          score: [100, 50, 50][index],
          findings: ['met', index === 0 ? 'met' : 'incorrect'].map((status, criterionIndex) => ({
            id: criterionIndex + 1, criterion: `Criterion ${criterionIndex + 1}`, status,
            evidence: `${id} runtime evidence.`, evidenceIds: [`E${index + 1}`], recommendation: '',
          })),
        })),
        captures: viewportIds.map((viewportId, index) => ({
          id: `E${index + 1}`, label: `${viewportId} full page`, viewportId,
          viewport: { width: [1440, 768, 390][index], height: [900, 1024, 844][index] },
          screenshot: '/9j/2Q==',
          assertions: [{ selector: '#nav', property: 'visible', expected: 'true', actual: 'true', passed: true }],
        })),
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
    document.getElementById('verification-navigation').checked = true;
    document.getElementById('verification-consent').checked = true;
    document.getElementById('verification-run').click();
  });
  await page.locator('#verification-report:not([hidden])').waitFor();
  assert.equal(await page.locator('#verification-score').textContent(), '50');
  assert.equal(await page.locator('#verification-met li').count(), 1);
  assert.match(await page.locator('#verification-incorrect').textContent(), /Criterion 2/);
  assert.equal(await page.locator('#verification-report script').count(), 0);
  assert.match(await page.locator('#verification-captures').textContent(), /Passed: #nav visible/);
  assert.equal(await page.locator('#verification-viewport-reports > section').count(), 3);
  assert.match(await page.locator('#verification-viewport-reports').textContent(), /Tablet \(768 x 1024\)/);
  assert.match(await page.locator('#verification-viewport-reports').textContent(), /Mobile \(390 x 844\)/);
  assert.equal(await page.locator('#verification-captures > section').count(), 3);
  assert.match(await page.locator('#verification-summary').textContent(), /all applicable viewports/);
  await page.evaluate(() => {
    const field = document.getElementById('verification-page');
    field.value = 'https://other.example/';
    field.dispatchEvent(new Event('input'));
  });
  assert.equal(await page.locator('#verification-report').getAttribute('hidden'), '');
  assert.equal(await page.locator('#verification-captures img').count(), 0);
  assert.equal(await page.locator('#verification-viewport-reports > section').count(), 0);
  await page.evaluate(() => {
    document.getElementById('verification-consent').checked = true;
    document.getElementById('verification-run').click();
  });
  await page.waitForFunction(() => document.getElementById('verification-status').textContent.includes('Verification failed'));
  assert.match(await page.locator('#error').textContent(), /shared daily verification limit/);
  assert.match(await page.locator('#verification-status').textContent(), /shared daily verification limit/);
  assert.equal(await page.locator('#verification-report').getAttribute('hidden'), '');
});
