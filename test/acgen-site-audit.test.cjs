/* eslint-disable no-restricted-syntax, no-await-in-loop, no-loop-func, no-script-url */
/* global globalThis */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { chromium } = require('playwright');

let auditSite;
let validateSiteAuditInput;
before(async () => {
  // eslint-disable-next-line import/no-relative-packages
  ({ auditSite, validateSiteAuditInput } = await import('../worker/site-audit.js'));
});

async function fixture(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function html(body = '') {
  return `<!doctype html><html lang="en"><head>
    <title>Shared fixture title</title>
    <meta name="description" content="This is the same descriptive metadata for these fixture pages and exercises duplicate detection.">
    </head><body><main><h1>Audit fixture</h1>${body}</main></body></html>`;
}

function options(origin, extra = {}) {
  return {
    allowedOrigins: new Set([origin]),
    signal: AbortSignal.timeout(60000),
    launch: () => chromium.launch(),
    ...extra,
  };
}

function input(origin, maxPages = 10) {
  return {
    url: `${origin}/start`, requestId: 'fixture-audit', kind: 'site-audit', maxPages,
  };
}

test('validates exact origins and integer crawl bounds without a Gemini key', () => {
  const origin = 'https://preview.example';
  const allowed = new Set([origin]);
  assert.equal(validateSiteAuditInput(input(origin), allowed), `${origin}/start`);
  assert.equal(validateSiteAuditInput({ ...input(origin), url: `${origin}/page#fragment` }, allowed), `${origin}/page`);
  for (const value of [undefined, null, {}, { ...input(origin), kind: 'verify' },
    ...[undefined, null, 0, 11, 1.5, '2'].map((maxPages) => ({ ...input(origin), maxPages }))]) {
    assert.throws(() => validateSiteAuditInput(value, allowed), /Site audit requires/);
  }
  for (const url of ['https://preview.example.attacker.invalid/', 'http://127.0.0.1/',
    'file:///etc/passwd', 'https://user:pass@preview.example/', 'javascript:alert(1)']) {
    assert.throws(() => validateSiteAuditInput({ ...input(origin), url }, allowed), /not allowed/);
  }
});

test('runs real axe in three isolated viewports and bounded robots-aware duplicate-metadata crawl', async (t) => {
  const requests = [];
  let externalRequests = 0;
  const outside = await fixture(t, (request, response) => {
    externalRequests += 1;
    response.end('Must never receive a request');
  });
  let writes = 0;
  const origin = await fixture(t, (request, response) => {
    requests.push(request.url);
    if (request.method === 'POST') writes += 1;
    if (request.url === '/robots.txt') {
      response.setHeader('Content-Type', 'text/plain');
      response.end('User-agent: *\nDisallow: /hidden\nAllow: /hidden/open$\nDisallow: /private*\nSitemap: https://untrusted.invalid/map.xml\n');
      return;
    }
    response.setHeader('Content-Type', 'text/html');
    response.end(html(`
      <a href="/second?tracking=1#fragment">Second</a>
      <a href="/hidden/open">Allowed exception</a>
      <a href="/third">Third</a>
      <a href="/hidden/closed">Excluded</a>
      <a href="/private/secret">Private wildcard</a>
      <a href="/admin/settings">Admin</a>
      <a href="/sign-in">Sign in</a>
      <a href="/archive.zip">Archive</a>
      <a href="${outside}/offsite">Offsite</a>
      <p style="color:#888;background-image:linear-gradient(white,black)">Manual contrast review</p>
      <button></button>
      ${'<img src="/pixel.svg">'.repeat(22)}
      <script type="application/ld+json">{"broken":</script>
      <script>
        if (window.axe) document.title = 'Axe must not persist to crawler';
        localStorage.setItem('visits', Number(localStorage.getItem('visits') || 0) + 1);
        document.body.dataset.visits = localStorage.getItem('visits');
        fetch('/write', { method: 'POST' }).catch(() => {});
        fetch('${outside}/post', { method: 'POST' }).catch(() => {});
        fetch('${outside}/get').catch(() => {});
      </script>
    `));
  });
  let browser;
  const report = await auditSite(input(origin, 3), options(origin, {
    launch: async () => {
      browser = await chromium.launch();
      return browser;
    },
  }));
  assert.equal(browser.isConnected(), false);
  assert.match(report.axeVersion, /^4\./);
  assert.deepEqual(report.accessibility.map(({ id, width, height }) => ({ id, width, height })), [
    { id: 'desktop', width: 1440, height: 900 },
    { id: 'tablet', width: 768, height: 1024 },
    { id: 'mobile', width: 390, height: 844 },
  ]);
  for (const viewport of report.accessibility) {
    assert.equal(viewport.status, 'complete', viewport.error);
    assert.ok(viewport.passes > 0);
    assert.equal(typeof viewport.inapplicable, 'number');
    const images = viewport.violations.find(({ id }) => id === 'image-alt');
    assert.ok(images);
    assert.equal(images.nodeCount, 22);
    assert.equal(images.nodes.length, 20);
    assert.equal(images.truncated, true);
    assert.ok(images.tags.includes('wcag2a'));
    assert.match(images.helpUrl, /^https:\/\/dequeuniversity.com\//);
    assert.ok(images.nodes[0].target.length);
    assert.match(images.nodes[0].html, /img/);
    assert.ok(images.nodes[0].failureSummary);
    assert.ok(viewport.incomplete.length > 0, 'Gradient contrast requires real manual review');
    assert.ok(viewport.incomplete.some(({ id }) => id === 'color-contrast'));
    assert.equal('score' in viewport, false);
  }
  assert.match(report.disclaimer, /do not establish WCAG conformance/);
  assert.equal(report.seo.status, 'partial');
  assert.equal(report.seo.limitReached, true);
  assert.deepEqual(report.seo.pages.map(({ url }) => url), [
    `${origin}/start`, `${origin}/second`, `${origin}/hidden/open`,
  ]);
  assert.ok(report.seo.pages.every((page) => page.status === 200));
  assert.ok(report.seo.pages.every((page) => page.title === 'Shared fixture title'));
  assert.equal(report.seo.duplicates.length, 2);
  assert.deepEqual(report.seo.duplicates.map(({ field }) => field), ['title', 'description']);
  assert.ok(report.seo.duplicates.every(({ urls }) => urls.length === 3));
  const { findings } = report.seo.pages[0];
  assert.ok(findings.some(({ id }) => id === 'structured-data-json'));
  assert.ok(findings.some(({
    id, selectors, explanation, fix, retest,
  }) => id === 'duplicate-title'
    && selectors[0] === 'title' && explanation && fix && retest));
  assert.ok(report.seo.skipped.some(({ url, reason }) => url.endsWith('/hidden/closed') && /robots/.test(reason)));
  assert.ok(report.seo.skipped.some(({ url, reason }) => url.endsWith('/third') && /limit/.test(reason)));
  for (const path of ['/write', '/admin/settings', '/sign-in', '/archive.zip', '/hidden/closed',
    '/private/secret', '/third', '/second?tracking=1']) {
    assert.equal(requests.includes(path), false, path);
  }
  assert.equal(writes, 0);
  assert.equal(externalRequests, 0);
  assert.ok(report.blockedRequests >= 9);
});

test('does not crawl when robots fails or uses unsupported policy', async (t) => {
  for (const policy of ['unavailable', 'User-agent: *\nCrawl-delay: 10\n',
    'User-agent: *\nDisallow: /\n', 'User-agent: *\nDisallow: /%61dmin\n']) {
    let documentLoads = 0;
    const origin = await fixture(t, (request, response) => {
      if (request.url === '/robots.txt') {
        response.setHeader('Content-Type', 'text/plain');
        response.statusCode = policy === 'unavailable' ? 503 : 200;
        response.end(policy);
      } else {
        documentLoads += 1;
        response.setHeader('Content-Type', 'text/html');
        response.end(html());
      }
    });
    const report = await auditSite(input(origin), options(origin));
    assert.equal(report.seo.status, 'blocked', policy);
    assert.equal(report.seo.pages.length, 0);
    assert.equal(documentLoads, 3, 'Only accessibility start documents may load');
    assert.equal(report.seo.skipped.length, 1);
    assert.ok(report.seo.warnings.length || /robots/.test(report.seo.skipped[0].reason));
    assert.ok(report.accessibility.every(({ status }) => status === 'complete'));
  }
});

test('reports viewport load failures explicitly, not as passing accessibility runs', async (t) => {
  const origin = await fixture(t, (request, response) => {
    response.setHeader('Content-Type', request.url === '/robots.txt' ? 'text/plain' : 'text/html');
    response.statusCode = request.url === '/robots.txt' ? 404 : 503;
    response.end(request.url === '/robots.txt' ? '' : html());
  });
  const report = await auditSite(input(origin, 1), options(origin));
  assert.ok(report.accessibility.every((viewport) => viewport.status === 'error'
    && /503/.test(viewport.error) && viewport.passes === null && viewport.inapplicable === null));
  assert.equal(report.seo.status, 'partial');
  assert.equal(report.seo.pages[0].status, 503);
  assert.ok(report.seo.pages[0].findings.some(({ id }) => id === 'http-error'));
});

test('rejects off-origin robots redirects without requesting their destination', async (t) => {
  let offsiteRequests = 0;
  const outside = await fixture(t, (request, response) => {
    offsiteRequests += 1;
    response.end('User-agent: *');
  });
  const origin = await fixture(t, (request, response) => {
    if (request.url === '/robots.txt') {
      response.writeHead(302, { Location: `${outside}/robots.txt` });
      response.end();
    } else {
      response.setHeader('Content-Type', 'text/html');
      response.end(html());
    }
  });
  const report = await auditSite(input(origin), options(origin));
  assert.equal(report.seo.status, 'blocked');
  assert.match(report.seo.warnings.join(' '), /outside/);
  assert.equal(offsiteRequests, 0);
});

test('browser redirects cannot bypass origin restrictions, including second-hop redirects', async (t) => {
  let offsiteRequests = 0;
  const outside = await fixture(t, (request, response) => {
    offsiteRequests += 1;
    response.end('Must never load');
  });
  let secondHopRequests = 0;
  const origin = await fixture(t, (request, response) => {
    if (request.url === '/robots.txt') {
      response.writeHead(404);
      response.end();
    } else if (request.url === '/start') {
      response.writeHead(302, { Location: '/second-hop' });
      response.end();
    } else {
      secondHopRequests += 1;
      response.writeHead(302, { Location: `${outside}/leak` });
      response.end();
    }
  });
  const report = await auditSite(input(origin), options(origin));
  assert.equal(offsiteRequests, 0);
  assert.equal(secondHopRequests, 0, 'Browser redirect chains are conservatively blocked');
  assert.ok(report.accessibility.every(({ status, error }) => status === 'error'
    && /redirect blocked/.test(error)));
  assert.equal(report.seo.status, 'partial');
  assert.equal(report.seo.pages[0].status, null);
  assert.match(report.seo.pages[0].error, /redirect blocked/);
});

test('internal deadline returns explicit partial results and the interrupted attempted URL', async (t) => {
  let expire;
  const originalTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === 100000) expire = callback;
    return originalTimeout(callback, delay, ...args);
  });
  let browser;
  const origin = await fixture(t, (request, response) => {
    if (request.url === '/robots.txt') {
      response.writeHead(404);
      response.end();
    } else if (request.url === '/slow') {
      expire();
    } else {
      response.setHeader('Content-Type', 'text/html');
      response.end(html('<a href="/slow">Slow page</a>'));
    }
  });
  const report = await auditSite(input(origin, 2), options(origin, {
    launch: async () => {
      browser = await chromium.launch();
      return browser;
    },
  }));
  assert.equal(browser.isConnected(), false);
  assert.ok(report.accessibility.every(({ status }) => status === 'complete'));
  assert.equal(report.seo.status, 'partial');
  assert.equal(report.seo.pages[0].status, 200);
  assert.equal(report.seo.pages[1].url, `${origin}/slow`);
  assert.equal(report.seo.pages[1].status, null);
  assert.ok(report.seo.pages[1].error);
  assert.match(report.seo.warnings.join(' '), /time limit/);
});

test('cancellation closes Chromium and rejects rather than returning a successful empty audit', async (t) => {
  const controller = new AbortController();
  let browser;
  const origin = await fixture(t, () => {
    controller.abort(new Error('Fixture cancelled'));
  });
  await assert.rejects(auditSite(input(origin), options(origin, {
    signal: controller.signal,
    launch: async () => {
      browser = await chromium.launch();
      return browser;
    },
  })), /Fixture cancelled/);
  assert.equal(browser.isConnected(), false);
});

test('an already-cancelled audit never launches a browser', async () => {
  const controller = new AbortController();
  controller.abort(new Error('Already cancelled'));
  await assert.rejects(auditSite(input('https://preview.example'), {
    allowedOrigins: new Set(['https://preview.example']),
    signal: controller.signal,
    launch: () => assert.fail('Must not launch'),
  }), /Already cancelled/);
});
