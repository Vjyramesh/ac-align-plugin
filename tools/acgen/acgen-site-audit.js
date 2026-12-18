import { daPageURL } from './acgen-verification.js';

const get = (id) => document.getElementById(id);
const viewportIds = ['desktop', 'tablet', 'mobile'];
const fields = ['site-audit-page', 'site-audit-pages', 'site-audit-consent'];

function element(tag, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function ruleList(rules, title) {
  const section = element('section');
  section.append(element('h5', `${title} (${rules.length})`));
  if (!rules.length) section.append(element('p', 'None returned for this captured state.'));
  rules.forEach((rule) => {
    const details = element('details');
    details.append(element('summary', `${rule.impact || 'Review'}: ${rule.help} (${rule.id})`));
    details.append(element('p', rule.description));
    details.append(element('p', `Rules: ${rule.tags.join(', ')}`));
    if (typeof rule.helpUrl === 'string' && /^https:\/\/(dequeuniversity\.com|www\.w3\.org)\//.test(rule.helpUrl)) {
      const link = element('a', 'Rule explanation and remediation');
      link.href = rule.helpUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      details.append(link);
    }
    details.append(element('p', `Affected nodes: ${rule.nodeCount}${rule.truncated ? ' (evidence truncated)' : ''}`));
    rule.nodes.forEach((node) => {
      const evidence = element('pre', JSON.stringify({
        target: node.target, html: node.html, fix: node.failureSummary,
      }, null, 2));
      details.append(evidence);
    });
    section.append(details);
  });
  return section;
}

export function renderSiteAudit(report) {
  if (!Array.isArray(report?.accessibility) || report.accessibility.length !== 3
    || new Set(report.accessibility.map((item) => item.id)).size !== 3
    || report.accessibility.some((item) => !viewportIds.includes(item.id)
      || !['complete', 'error'].includes(item.status)
      || (item.status === 'complete' && (!Array.isArray(item.violations)
        || !Array.isArray(item.incomplete) || !Number.isInteger(item.passes))))
    || !['complete', 'partial', 'blocked'].includes(report.seo?.status)
    || !Array.isArray(report.seo.pages) || !Array.isArray(report.seo.warnings)
    || !Array.isArray(report.seo.skipped) || !Array.isArray(report.seo.duplicates)) {
    throw new Error('The Worker returned an incomplete browser audit. No clean result is inferred.');
  }
  const accessibility = get('site-audit-accessibility');
  const seo = get('site-audit-seo');
  accessibility.replaceChildren();
  seo.replaceChildren();
  report.accessibility.forEach((viewport) => {
    const section = element('section');
    section.append(element('h4', `${viewport.label} (${viewport.width} x ${viewport.height})`));
    if (viewport.status === 'error') {
      section.append(element('p', `Could not audit: ${viewport.error}`));
    } else {
      section.append(element('p', `${viewport.passes} rules passed; ${viewport.violations.length} violated; ${viewport.incomplete.length} require review. Not a WCAG compliance score.`));
      section.append(
        ruleList(viewport.violations, 'Violations to fix'),
        ruleList(viewport.incomplete, 'Incomplete checks requiring manual review'),
      );
    }
    accessibility.append(section);
  });
  seo.append(element('p', `Crawl: ${report.seo.status}. ${report.seo.pages.length} of at most ${report.seo.maxPages} pages inspected.${report.seo.limitReached ? ' Crawl limit reached; remaining pages were not inspected.' : ''}`));
  report.seo.warnings.forEach((warning) => seo.append(element('p', warning)));
  report.seo.pages.forEach((page) => {
    const details = element('details');
    const responseStatus = page.status === null ? 'no HTTP response' : `HTTP ${page.status}`;
    details.append(element('summary', `${page.url} (${responseStatus})`));
    details.append(element('p', `Title: ${page.title || '(missing)'}`));
    details.append(element('p', `Description: ${page.description || '(missing)'}`));
    if (!Array.isArray(page.findings)) throw new Error('The Worker returned invalid SEO evidence.');
    page.findings.forEach((finding) => {
      const section = element('section');
      section.append(
        element('h5', `${finding.priority}: ${finding.title}`),
        element('p', `Evidence: ${typeof finding.evidence === 'string' ? finding.evidence : JSON.stringify(finding.evidence)}`),
        element('p', `Recommended fix: ${finding.fix}`),
        element('p', `Retest: ${finding.retest}`),
      );
      details.append(section);
    });
    if (!page.findings.length) {
      details.append(element('p', page.status >= 200 && page.status < 300
        ? 'No issues detected by the implemented checks. This is not a full SEO certification.'
        : 'No completed SEO findings for this response; review crawl errors and coverage warnings.'));
    }
    seo.append(details);
  });
  report.seo.duplicates.forEach((duplicate) => {
    seo.append(element('p', `Duplicate ${duplicate.field}: ${duplicate.value}. Pages: ${duplicate.urls.join(', ')}. Write distinct metadata for pages with different intent, then recrawl. For truly duplicate content, review canonical consolidation instead.`));
  });
  if (report.seo.skipped.length) {
    const details = element('details');
    details.append(element('summary', `Skipped URLs (${report.seo.skipped.length})`));
    report.seo.skipped.forEach((item) => details.append(element('p', `${item.url}: ${item.reason}`)));
    seo.append(details);
  }
  get('site-audit-context').textContent = `${report.url} / ${report.checkedAt} / axe ${report.axeVersion || 'version not supplied'} / ${report.blockedRequests} requests blocked by browser restrictions`;
  get('site-audit-report').hidden = false;
}

export default function initSiteAudit({
  getConnection, getDAContext, onBusy, showError,
}) {
  let controller;
  let daURL = '';
  let overridden = false;

  function invalidate() {
    get('site-audit-report').hidden = true;
    get('site-audit-accessibility').replaceChildren();
    get('site-audit-seo').replaceChildren();
    get('site-audit-consent').checked = false;
    get('site-audit-status').textContent = 'Browser accessibility audit and SEO crawl not run.';
  }

  function refreshContext() {
    const nextURL = daPageURL(getDAContext());
    if (!overridden && daURL !== nextURL) {
      invalidate();
      get('site-audit-page').value = nextURL;
    }
    daURL = nextURL;
  }

  fields.forEach((id) => get(id).addEventListener('input', () => {
    if (id === 'site-audit-consent') return;
    if (id === 'site-audit-page') overridden = true;
    invalidate();
  }));
  get('site-audit-use-da').addEventListener('click', () => {
    overridden = false;
    invalidate();
    get('site-audit-page').value = daPageURL(getDAContext());
    refreshContext();
  });
  get('site-audit-clear').addEventListener('click', invalidate);
  get('site-audit-cancel').addEventListener('click', () => controller?.abort());
  get('site-audit-run').addEventListener('click', async () => {
    if (controller) return;
    if (!get('site-audit-consent').checked) {
      showError('Confirm permission to inspect the page and crawl its public same-origin links.');
      return;
    }
    const connection = getConnection();
    if (!connection?.auditSite) {
      showError('Connect Jira in Settings to authorize Cloudflare browser usage. No Jira issue or Gemini key is required.');
      return;
    }
    const maxPages = Number(get('site-audit-pages').value);
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 10) {
      showError('Choose a crawl limit from 1 to 10 pages.');
      return;
    }
    controller = new AbortController();
    const { signal } = controller;
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => controller.abort(), 190000);
    const cancelRemote = () => {
      connection.cancelVerification(requestId).catch(() => {
        showError('Cancellation could not be confirmed. The remote browser is limited to three minutes.');
      });
    };
    signal.addEventListener('abort', cancelRemote, { once: true });
    const url = get('site-audit-page').value.trim();
    invalidate();
    onBusy(true);
    [...fields, 'site-audit-use-da', 'site-audit-run', 'site-audit-clear'].forEach((id) => { get(id).disabled = true; });
    get('site-audit-cancel').hidden = false;
    get('site-audit-status').textContent = 'Running axe on desktop, tablet, and mobile, then crawling public same-origin pages. This can take up to three minutes...';
    try {
      const report = await connection.auditSite({ url, maxPages, requestId }, signal);
      signal.throwIfAborted();
      renderSiteAudit(report);
      get('site-audit-status').textContent = 'Browser audit finished. Review viewport errors, crawl coverage, violations, and manual checks; no conformance or ranking claim is made.';
    } catch (error) {
      get('site-audit-report').hidden = true;
      get('site-audit-status').textContent = signal.aborted
        ? 'Browser audit cancelled or timed out; no report is displayed.'
        : `Browser audit failed. ${error.message}`;
      if (!signal.aborted) showError(error.message);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancelRemote);
      controller = undefined;
      [...fields, 'site-audit-use-da', 'site-audit-run', 'site-audit-clear'].forEach((id) => { get(id).disabled = false; });
      get('site-audit-cancel').hidden = true;
      onBusy(false);
    }
  });
  return {
    refreshContext,
    reset() {
      controller?.abort();
      overridden = false;
      invalidate();
      get('site-audit-page').value = daPageURL(getDAContext());
    },
  };
}
