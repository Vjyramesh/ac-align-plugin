/* global CSS, document, window */
import axe from 'axe-core';
import { pageURL, VerificationError } from './verification-core.js';

const viewports = [
  {
    id: 'desktop', label: 'Desktop', width: 1440, height: 900,
  },
  {
    id: 'tablet', label: 'Tablet', width: 768, height: 1024,
  },
  {
    id: 'mobile', label: 'Mobile', width: 390, height: 844,
  },
];
const tags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const clip = (value, limit = 500) => String(value || '').slice(0, limit);
const unsafePath = /(?:^|\/)(?:admin|login|log-in|signin|sign-in|logout|log-out|signout|sign-out|download|downloads)(?:[/.;-]|$)|\.(?:pdf|zip|gz|tar|exe|dmg|csv|docx?|xlsx?|pptx?|jpe?g|png|gif|webp|svg|mp[34]|webm|woff2?)(?:\/|$)/i;

export function validateSiteAuditInput(input, allowedOrigins) {
  if (!input || typeof input !== 'object' || input.kind !== 'site-audit'
    || !Number.isInteger(input.maxPages) || input.maxPages < 1 || input.maxPages > 10) {
    throw new VerificationError('Site audit requires kind site-audit and maxPages between 1 and 10.');
  }
  return pageURL(input.url, allowedOrigins);
}

function crawlURL(value, base, origin) {
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin
      || url.username || url.password || unsafePath.test(decodeURIComponent(url.pathname))) {
      return null;
    }
    url.hash = '';
    url.search = '';
    return url.href;
  } catch {
    return null;
  }
}

function robotsPolicy(source) {
  const groups = [];
  let group;
  let hasRules = false;
  source.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw) => {
    const line = raw.split('#')[0].trim();
    if (!line) return;
    const match = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!match) throw new Error('Unsupported robots.txt syntax.');
    const [, directive, value] = match;
    const key = directive.toLowerCase();
    if (key === 'sitemap') return; // Sitemaps are deliberately not fetched.
    if (key === 'user-agent') {
      if (!group || hasRules) {
        group = { agents: [], rules: [] };
        groups.push(group);
        hasRules = false;
      }
      if (!value) throw new Error('Empty robots.txt user-agent.');
      group.agents.push(value.toLowerCase());
    } else {
      if (!group) throw new Error('Robots.txt directive outside a user-agent group.');
      hasRules = true;
      group.rules.push({ key, value });
    }
  });
  const rules = groups.filter(({ agents }) => agents.includes('*')).flatMap((g) => g.rules)
    .map(({ key, value }) => {
      if (!['allow', 'disallow'].includes(key)) throw new Error(`Unsupported robots.txt directive: ${key}.`);
      if (!value) return null;
      // Do not guess at non-ASCII, encoded, or non-path matching semantics.
      if (!value.startsWith('/') || /[^\x21-\x7e]|%|\\/.test(value) || /\$(?!$)/.test(value)) {
        throw new Error('Unsupported robots.txt path pattern.');
      }
      const anchored = value.endsWith('$');
      const pattern = (anchored ? value.slice(0, -1) : value)
        .split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      return {
        allow: key === 'allow',
        length: value.replace(/[*$]/g, '').length,
        pattern: new RegExp(`^${pattern}${anchored ? '$' : ''}`),
      };
    }).filter(Boolean);
  return (url) => {
    const path = new URL(url).pathname;
    // Encoded paths require RFC octet normalization; skip rather than guess.
    if (path.includes('%')) return false;
    const matches = rules.filter((rule) => rule.pattern.test(path))
      .sort((a, b) => b.length - a.length || Number(b.allow) - Number(a.allow));
    return !matches.length || matches[0].allow;
  };
}

async function readRobots(context, origin) {
  let url = `${origin}/robots.txt`;
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    // APIRequestContext does not use browser routing. Check every hop separately.
    if (new URL(url).origin !== origin || new URL(url).username || new URL(url).password) {
      throw new Error('Robots.txt redirected outside the audited origin.');
    }
    // eslint-disable-next-line no-await-in-loop
    const response = await context.request.get(url, {
      maxRedirects: 0,
      timeout: 5000,
      failOnStatusCode: false,
      headers: { Accept: 'text/plain', 'User-Agent': 'AcgenSiteAudit' },
    });
    try {
      const status = response.status();
      if ([301, 302, 303, 307, 308].includes(status)) {
        const { location } = response.headers();
        if (!location) throw new Error('Robots.txt redirect has no destination.');
        url = new URL(location, url).href;
      } else {
        if (status === 404 || status === 410) return () => true;
        if (status !== 200) throw new Error(`Robots.txt unavailable (HTTP ${status}).`);
        const headers = response.headers();
        if (!/^text\/plain(?:;|$)/i.test(headers['content-type'] || '')) {
          throw new Error('Robots.txt is not text/plain; crawler skipped.');
        }
        if (Number(headers['content-length']) > 65536) throw new Error('Robots.txt exceeds 64 KiB.');
        // eslint-disable-next-line no-await-in-loop
        const body = await response.body();
        if (body.length > 65536) throw new Error('Robots.txt exceeds 64 KiB.');
        return robotsPolicy(new TextDecoder().decode(body));
      }
    } finally {
      // eslint-disable-next-line no-await-in-loop
      await response.dispose();
    }
  }
  throw new Error('Too many robots.txt redirects.');
}

// Runs on a separate, unmodified crawl document, never the axe-injected document.
function extractSEO() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  const selector = (element) => {
    if (element.id) return `#${CSS.escape(element.id)}`;
    const parts = [];
    for (let el = element; el?.parentElement && parts.length < 6; el = el.parentElement) {
      parts.unshift(`${el.localName}:nth-child(${[...el.parentElement.children].indexOf(el) + 1})`);
    }
    return parts.join(' > ') || element.localName;
  };
  const all = (query) => [...document.querySelectorAll(query)];
  const findings = [];
  let omittedFindings = 0;
  const add = (id, priority, title, element, evidence, explanation, fix, retest) => {
    if (findings.length >= 100) {
      omittedFindings += 1;
      return;
    }
    findings.push({
      id,
      priority,
      title,
      selectors: [typeof element === 'string' ? element : selector(element)],
      evidence: clean(evidence),
      explanation,
      fix,
      retest,
    });
  };
  const titleElements = all('head title');
  const title = clean(titleElements[0]?.textContent);
  const descriptions = all('meta[name]').filter((el) => el.name.toLowerCase() === 'description');
  const description = clean(descriptions[0]?.content);
  if (!title) {
    add(
      'title-missing',
      'high',
      'Missing page title',
      'head',
      'No non-empty title found.',
      'A descriptive title identifies the page to users and search engines.',
      'Add a unique descriptive title.',
      'Inspect the rendered head and rerun the audit.',
    );
  }
  if (titleElements.length > 1) {
    add(
      'title-multiple',
      'medium',
      'Multiple titles',
      'head',
      `${titleElements.length} title elements`,
      'Multiple titles make the intended title ambiguous.',
      'Keep one descriptive title.',
      'Check that head contains exactly one title.',
    );
  }
  if (title && (title.length < 15 || title.length > 60)) {
    add(
      'title-length-heuristic',
      'low',
      'Review title length (heuristic)',
      'title',
      `${title.length} characters: ${title}`,
      'Length is an editorial heuristic, not a ranking or conformance requirement.',
      'Review clarity and likely search-result truncation; change only if helpful.',
      'Review the title in context, not only its character count.',
    );
  }
  if (!description) {
    add(
      'description-missing',
      'medium',
      'Missing meta description',
      'head',
      'No non-empty meta description found.',
      'A description can inform search snippets; search engines may choose other text.',
      'Add a concise page-specific meta description.',
      'Inspect rendered metadata and rerun.',
    );
  }
  if (descriptions.length > 1) {
    add(
      'description-multiple',
      'medium',
      'Multiple meta descriptions',
      'head',
      `${descriptions.length} descriptions`,
      'The intended description is ambiguous.',
      'Keep one page-specific description.',
      'Check that only one description remains.',
    );
  }
  if (description && (description.length < 50 || description.length > 160)) {
    add(
      'description-length-heuristic',
      'low',
      'Review description length (heuristic)',
      descriptions[0],
      `${description.length} characters`,
      'Length is an editorial heuristic, not a ranking requirement.',
      'Review usefulness and potential truncation.',
      'Review the complete description in context.',
    );
  }
  const canonicals = all('link[rel]').filter((el) => el.rel.toLowerCase().split(/\s+/).includes('canonical'));
  const canonical = canonicals.map((el) => clean(el.getAttribute('href'))).slice(0, 20);
  if (!canonical.length) {
    add(
      'canonical-missing',
      'low',
      'Review missing canonical',
      'head',
      'No canonical link found.',
      'Canonical links can clarify preferred URLs; absence alone is not an error.',
      'Decide whether an absolute canonical is appropriate for this page.',
      'Verify the intended canonical and its destination manually.',
    );
  }
  if (canonicals.length > 1) {
    add(
      'canonical-multiple',
      'medium',
      'Multiple canonical links',
      'head',
      `${canonicals.length} canonical links`,
      'Conflicting hints can obscure the preferred URL.',
      'Keep a single intended canonical.',
      'Inspect rendered canonical links.',
    );
  }
  canonicals.slice(0, 20).forEach((el) => {
    try {
      if (!/^https?:$/.test(new URL(el.getAttribute('href')).protocol)) throw new Error();
    } catch {
      add(
        'canonical-url',
        'medium',
        'Canonical is not an absolute HTTP URL',
        el,
        el.getAttribute('href'),
        'An absolute HTTP URL avoids ambiguous canonical resolution.',
        'Use the intended absolute canonical URL.',
        'Resolve the canonical and check its HTTP response manually.',
      );
    }
  });
  const headings = all('h1,h2,h3,h4,h5,h6');
  const h1s = headings.filter((el) => el.localName === 'h1');
  if (h1s.length !== 1) {
    add(
      'h1-review',
      'medium',
      'Review primary heading structure',
      'body',
      `${h1s.length} h1 elements`,
      'A clear primary heading is useful; one h1 is a heuristic, not a universal conformance rule.',
      'Review whether the page has a clear descriptive primary heading.',
      'Review heading structure and page purpose manually.',
    );
  }
  let previous = 0;
  headings.slice(0, 200).forEach((el) => {
    const level = Number(el.localName[1]);
    if (!clean(el.textContent) || (previous && level > previous + 1)) {
      add(
        'heading-review',
        'low',
        'Review heading hierarchy',
        el,
        `${el.localName}: ${clean(el.textContent)}`,
        'Empty or skipped heading levels can make document structure harder to follow.',
        'Use descriptive headings in a logical hierarchy.',
        'Review the heading outline with assistive technology.',
      );
    }
    previous = level;
  });
  const lang = clean(document.documentElement.lang);
  if (!lang) {
    add(
      'lang-missing',
      'high',
      'Document language is missing',
      'html',
      'html has no non-empty lang attribute.',
      'Assistive technology needs the document language for pronunciation.',
      'Set the correct BCP 47 language on html.',
      'Inspect html lang and test pronunciation manually.',
    );
  }
  const robots = all('meta[name]').filter((el) => /^(robots|googlebot|bingbot)$/i.test(el.name))
    .slice(0, 20).map((el) => ({ name: el.name, content: clean(el.content) }));
  robots.filter((el) => /(?:^|[,\s])(noindex|none)(?:$|[,\s])/i.test(el.content)).forEach((el) => {
    add(
      'noindex-review',
      'high',
      'Confirm intentional indexing restriction',
      `meta[name="${el.name}"]`,
      el.content,
      'This directive requests exclusion from indexing; preview sites may intentionally use it.',
      'Keep it for private previews; remove only if this public page should be indexed.',
      'Check rendered meta directives and X-Robots-Tag on the published URL.',
    );
  });
  const hreflang = all('link[hreflang]').slice(0, 100).map((el) => ({
    lang: clean(el.hreflang), href: clean(el.getAttribute('href')),
  }));
  all('link[hreflang]').slice(0, 100).forEach((el) => {
    let valid = true;
    try { valid = /^https?:$/.test(new URL(el.getAttribute('href')).protocol); } catch { valid = false; }
    if (!el.hreflang.trim() || !valid) {
      add(
        'hreflang-url',
        'medium',
        'Incomplete alternate-language link',
        el,
        el.outerHTML,
        'Alternate-language annotations need a language value and usable absolute destination.',
        'Provide the intended language code and absolute HTTP URL.',
        'Manually verify language codes, reciprocal links, and destination status.',
      );
    }
  });
  const links = all('a[href]');
  links.slice(0, 1000).forEach((el) => {
    const name = clean(el.getAttribute('aria-label') || el.textContent
      || [...el.querySelectorAll('img[alt]')].map((img) => img.alt).join(' '));
    if (!name || /^(click here|here|read more|learn more)$/i.test(name)) {
      add(
        'link-text-review',
        'medium',
        'Review link text',
        el,
        `${name || '(empty)'} → ${el.getAttribute('href')}`,
        'This is a heuristic; computed accessible names and surrounding context require manual review.',
        'Use a descriptive accessible link name appropriate to its context.',
        'Inspect its computed accessible name and read it in context.',
      );
    }
  });
  const images = all('img');
  images.slice(0, 200).filter((el) => !el.hasAttribute('alt')).forEach((el) => {
    add(
      'image-alt-missing',
      'high',
      'Image has no alt attribute',
      el,
      el.getAttribute('src'),
      'Informative images need alternatives; decorative images usually need alt="".',
      'Add a meaningful alternative or explicitly empty alt for decoration.',
      'Review image purpose and rerun axe; manually assess alternative quality.',
    );
  });
  const structuredData = all('script[type="application/ld+json"]').slice(0, 50).map((el) => {
    try {
      if (el.textContent.length > 100000) throw new Error('Too large');
      JSON.parse(el.textContent);
      return { selector: selector(el), validJSON: true };
    } catch {
      add(
        'structured-data-json',
        'medium',
        'Structured data is not parseable within audit limits',
        el,
        clean(el.textContent).slice(0, 200),
        'Only JSON syntax is checked; vocabulary, schema semantics, and rich-result eligibility are not validated.',
        'Correct JSON syntax, or review scripts over 100,000 characters separately.',
        'Parse JSON again and use an appropriate schema validator manually.',
      );
      return { selector: selector(el), validJSON: false };
    }
  });
  const counts = {
    headings: headings.length,
    links: links.length,
    images: images.length,
    structuredData: document.querySelectorAll('script[type="application/ld+json"]').length,
  };
  const metadataTruncated = {
    title: (titleElements[0]?.textContent.length || 0) > 1000,
    description: (descriptions[0]?.content.length || 0) > 1000,
  };
  return {
    title,
    description,
    canonical,
    lang,
    robots,
    hreflang,
    headings: headings.slice(0, 200).map((el) => ({
      level: Number(el.localName[1]), text: clean(el.textContent), selector: selector(el),
    })),
    structuredData,
    counts,
    findings,
    truncated: omittedFindings > 0 || headings.length > 200 || links.length > 1000
      || images.length > 200 || counts.structuredData > 50 || canonicals.length > 20
      || document.querySelectorAll('link[hreflang]').length > 100
      || metadataTruncated.title || metadataTruncated.description,
    metadataTruncated,
    omittedFindings,
    hrefs: links.slice(0, 1000).map((el) => el.href),
  };
}

export async function auditSite(input, {
  allowedOrigins, assetOrigins = new Set(), signal, launch,
}) {
  const url = validateSiteAuditInput(input, allowedOrigins);
  signal?.throwIfAborted();
  const deadline = new AbortController();
  const active = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(
    new VerificationError('Site audit exceeded its 100-second time limit.'),
  ), 100000);
  let browser;
  let closing;
  const close = () => {
    if (browser && !closing) closing = browser.close().catch(() => {});
    return closing;
  };
  active.addEventListener('abort', close, { once: true });
  const { origin } = new URL(url);
  const result = {
    url,
    checkedAt: new Date().toISOString(),
    axeVersion: axe.version,
    accessibility: [],
    disclaimer: 'Automated checks do not establish WCAG conformance. Incomplete results and untested requirements need manual review. SEO findings are evidence-based checks, not ranking scores.',
    seo: {
      status: 'complete',
      pages: [],
      skipped: [],
      warnings: [],
      maxPages: input.maxPages,
      limitReached: false,
      duplicates: [],
    },
    blockedRequests: 0,
  };
  const skip = (target, reason) => {
    if (result.seo.skipped.length < 100) {
      result.seo.skipped.push({ url: clip(target, 2000), reason });
    } else if (!result.seo.warnings.includes('Skipped URL details truncated at 100.')) {
      result.seo.warnings.push('Skipped URL details truncated at 100.');
    }
  };
  const session = async (viewport, robots) => {
    active.throwIfAborted();
    const context = await browser.newContext({
      viewport, serviceWorkers: 'block', acceptDownloads: false, userAgent: 'AcgenSiteAudit',
    });
    const state = { navigationError: '', expectedURL: '', navigating: false };
    try {
      let mainPage;
      context.on('page', (page) => {
        if (mainPage) {
          result.blockedRequests += 1;
          page.close().catch(() => {});
        } else mainPage = page;
        page.on('dialog', (dialog) => dialog.dismiss().catch(() => {}));
        page.on('download', (download) => download.cancel().catch(() => {}));
      });
      await context.route('**/*', async (route) => {
        const request = route.request();
        let target;
        try { target = new URL(request.url()); } catch { /* Deny invalid URLs. */ }
        const navigation = request.isNavigationRequest();
        const normalized = target && crawlURL(target.href, url, origin);
        if (!target || !['http:', 'https:'].includes(target.protocol)
          || target.username || target.password || !['GET', 'HEAD', 'OPTIONS'].includes(request.method())
          || (target.origin !== origin && (navigation || !assetOrigins.has(target.origin)))
          || (robots && target.origin === origin && !robots(target.href))
          || (navigation && (request.frame() !== mainPage?.mainFrame()
            || !state.navigating || target.href !== state.expectedURL
            || (robots && (!normalized || target.search || !robots(normalized)))))) {
          result.blockedRequests += 1;
          await route.abort();
        } else {
          if (navigation) state.navigating = false;
          let response;
          try {
            // Browser redirect chains bypass route handlers after the first hop.
            // Reject them rather than allowing an unchecked destination to load.
            response = await route.fetch({ maxRedirects: 0, timeout: 8000 });
            if (response.status() >= 300 && response.status() < 400
              && response.headers().location) {
              result.blockedRequests += 1;
              if (navigation) state.navigationError = 'Browser redirect blocked: audit the final URL directly.';
              await route.abort();
            } else await route.fulfill({ response });
          } catch {
            await route.abort().catch(() => {});
          } finally {
            await response?.dispose().catch(() => {});
          }
        }
      });
      await context.routeWebSocket('**/*', (socket) => {
        result.blockedRequests += 1;
        socket.close();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      page.setDefaultNavigationTimeout(8000);
      return {
        context,
        page,
        state,
        navigate: (target) => {
          state.navigationError = '';
          state.expectedURL = target;
          state.navigating = true;
          return page.goto(target, { waitUntil: 'domcontentloaded' });
        },
      };
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
  };
  try {
    browser = await launch();
    active.throwIfAborted();
    for (const viewport of viewports) {
      const report = {
        ...viewport, status: 'error', violations: [], incomplete: [], passes: null, inapplicable: null,
      };
      let runtime;
      try {
        // eslint-disable-next-line no-await-in-loop
        runtime = await session({ width: viewport.width, height: viewport.height });
        // eslint-disable-next-line no-await-in-loop
        const response = await runtime.navigate(url);
        if (!response?.ok() || !/html/i.test(response.headers()['content-type'] || '')) {
          throw new Error(`Page did not load as HTML (HTTP ${response?.status() || 'unavailable'}).`);
        }
        // eslint-disable-next-line no-await-in-loop
        await runtime.page.addScriptTag({ content: axe.source });
        // eslint-disable-next-line no-await-in-loop
        const data = await Promise.race([
          runtime.page.evaluate(async (runTags) => {
            const audit = await window.axe.run(document, {
              runOnly: { type: 'tag', values: runTags },
            });
            const rules = (items) => items.map((item) => ({
              id: item.id,
              impact: item.impact,
              help: item.help,
              description: item.description,
              helpUrl: item.helpUrl,
              tags: item.tags,
              nodeCount: item.nodes.length,
              truncated: item.nodes.length > 20,
              nodes: item.nodes.slice(0, 20).map((node) => ({
                target: node.target.map((target) => (Array.isArray(target)
                  ? target.map((part) => String(part).slice(0, 500))
                  : String(target).slice(0, 500))),
                html: (node.html || '').slice(0, 1500),
                failureSummary: (node.failureSummary || '').slice(0, 2000),
              })),
            }));
            return {
              violations: rules(audit.violations),
              incomplete: rules(audit.incomplete),
              passes: audit.passes.length,
              inapplicable: audit.inapplicable.length,
            };
          }, tags),
          new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(
              new Error('Axe exceeded its 15-second viewport limit.'),
            ), 15000);
            runtime.page.once('close', () => {
              clearTimeout(timeout);
              reject(new Error('Accessibility page closed.'));
            });
          }),
        ]);
        Object.assign(report, data, { status: 'complete' });
      } catch (error) {
        active.throwIfAborted();
        report.error = clip(runtime?.state.navigationError || error.message);
      } finally {
        // eslint-disable-next-line no-await-in-loop
        await runtime?.context.close().catch(() => {});
      }
      result.accessibility.push(report);
    }
    const { seo } = result;
    let runtime;
    try {
      runtime = await session({ width: 1440, height: 900 });
      let permits;
      try {
        permits = await readRobots(runtime.context, origin);
      } catch (error) {
        active.throwIfAborted();
        seo.status = 'blocked';
        seo.warnings.push(clip(error.message));
        skip(url, 'Crawler skipped because robots.txt policy could not be established.');
        return result;
      }
      // Install crawler policy before any document or subframe can navigate.
      await runtime.context.close();
      runtime = await session({ width: 1440, height: 900 }, permits);
      const start = crawlURL(url, url, origin);
      if (!start || !permits(start)) {
        seo.status = 'blocked';
        skip(url, start ? 'Excluded by robots.txt.' : 'Unsafe crawl URL.');
        return result;
      }
      const queue = [start];
      const seen = new Set(queue);
      let attempts = 0;
      while (queue.length && attempts < input.maxPages) {
        active.throwIfAborted();
        const target = queue.shift();
        attempts += 1;
        let httpStatus = null;
        try {
          // eslint-disable-next-line no-await-in-loop
          const response = await runtime.navigate(target);
          if (!response) throw new Error('No navigation response.');
          httpStatus = response.status();
          if (!/html/i.test(response.headers()['content-type'] || '')) {
            seo.status = 'partial';
            seo.pages.push({
              url: target,
              status: response.status(),
              title: '',
              description: '',
              error: 'Response was not HTML; SEO extraction skipped.',
              findings: [],
            });
            skip(target, `Not HTML (HTTP ${response.status()}).`);
            // eslint-disable-next-line no-continue
            continue;
          }
          // eslint-disable-next-line no-await-in-loop
          const extracted = await runtime.page.evaluate(extractSEO);
          const { hrefs, ...metadata } = extracted;
          const record = {
            url: target, finalURL: runtime.page.url(), status: response.status(), ...metadata,
          };
          const headerRobots = clip(response.headers()['x-robots-tag']);
          if (headerRobots) {
            record.xRobotsTag = headerRobots;
            seo.warnings.push(`X-Robots-Tag on ${target}: ${headerRobots}`);
          }
          if (!response.ok()) {
            seo.status = 'partial';
            record.findings.unshift({
              id: 'http-error',
              priority: 'high',
              title: 'Page returned an HTTP error',
              selectors: [],
              evidence: `HTTP ${response.status()}`,
              explanation: 'Error responses may prevent indexing and normal access.',
              fix: 'Restore the intended page response or remove obsolete links.',
              retest: 'Request this URL again and verify the intended HTTP status.',
            });
          }
          if (record.truncated) {
            seo.status = 'partial';
            seo.warnings.push(`DOM findings or discovery truncated for ${target}.`);
          }
          seo.pages.push(record);
          hrefs.forEach((href) => {
            const candidate = crawlURL(href, record.finalURL, origin);
            if (!candidate) {
              skip(href, 'Outside the origin, unsafe path, credentials, or unsupported URL.');
              return;
            }
            if (seen.has(candidate)) return;
            seen.add(candidate);
            if (!permits(candidate)) {
              skip(candidate, 'Excluded by robots.txt.');
              return;
            }
            if (queue.length >= 100) {
              seo.limitReached = true;
              seo.status = 'partial';
              skip(candidate, 'Discovery queue limit reached.');
              return;
            }
            queue.push(candidate);
          });
        } catch (error) {
          seo.status = 'partial';
          seo.pages.push({
            url: target,
            status: httpStatus,
            title: '',
            description: '',
            error: clip(runtime.state.navigationError || error.message),
            findings: [],
          });
          active.throwIfAborted();
        }
      }
      if (queue.length) {
        seo.limitReached = true;
        seo.status = 'partial';
        queue.forEach((target) => skip(target, 'Page limit reached.'));
      }
      if (!seo.pages.length) seo.status = 'blocked';
      for (const field of ['title', 'description']) {
        const groups = new Map();
        const comparable = seo.pages.filter(
          (page) => page[field] && !page.metadataTruncated?.[field],
        );
        comparable.forEach((page) => {
          const value = page[field].toLocaleLowerCase().replace(/\s+/g, ' ').trim();
          if (!groups.has(value)) groups.set(value, []);
          groups.get(value).push(page);
        });
        groups.forEach((pages, value) => {
          if (pages.length < 2) return;
          const urls = pages.map((page) => page.url);
          seo.duplicates.push({ field, value, urls });
          pages.forEach((page) => page.findings.push({
            id: `duplicate-${field}`,
            priority: 'medium',
            title: `Duplicate ${field} across crawled pages`,
            selectors: [field === 'title' ? 'title' : 'meta[name="description"]'],
            evidence: `${clip(page[field])} — also found on ${
              urls.filter((item) => item !== page.url).join(', ')}`,
            explanation: 'Identical metadata may make distinct pages harder to distinguish; intentional duplicates need manual review.',
            fix: `Write a page-specific ${field}, or review whether these URLs represent duplicate content.`,
            retest: 'Recrawl the affected URLs and compare their rendered metadata.',
          }));
        });
      }
      const priority = { high: 0, medium: 1, low: 2 };
      seo.pages.forEach((page) => page.findings.sort(
        (a, b) => priority[a.priority] - priority[b.priority],
      ));
      seo.warnings.push('Only bounded rendered HTML pages were checked. No sitemap was fetched. Structured data checks validate JSON syntax only; indexing, ranking, language reciprocity, and semantic validity require manual review.');
      return result;
    } finally {
      await runtime?.context.close().catch(() => {});
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (!deadline.signal.aborted) throw error;
    viewports.filter((viewport) => !result.accessibility.some(
      (report) => report.id === viewport.id,
    ))
      .forEach((viewport) => result.accessibility.push({
        ...viewport,
        status: 'error',
        error: 'Audit time limit reached before this viewport completed.',
        violations: [],
        incomplete: [],
        passes: null,
        inapplicable: null,
      }));
    result.seo.status = 'partial';
    result.seo.warnings.push('Audit time limit reached. The crawl is incomplete, not a clean result.');
    skip(url, 'Audit time limit reached.');
    return result;
  } finally {
    clearTimeout(timer);
    active.removeEventListener('abort', close);
    await close();
  }
}
