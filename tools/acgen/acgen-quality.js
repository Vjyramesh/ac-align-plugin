import { daPageURL } from './acgen-verification.js';

const get = (id) => document.getElementById(id);
const categories = ['performance', 'seo'];

export function qualityURL(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Enter a public HTTPS page URL without credentials.');
  }
  if (url.protocol !== 'https:' || url.username || url.password
    || !url.hostname.includes('.') || /^[\d.]+$/.test(url.hostname)
    || /(^|\.)(localhost|local|internal|test|invalid|example)$/.test(url.hostname)
    || url.hostname.includes(':')) {
    throw new Error('Enter a public HTTPS page URL without credentials. Local/private pages cannot be audited.');
  }
  url.hash = '';
  return url.href;
}

export function qualityReport(payload, { url, device, target }) {
  const result = payload?.lighthouseResult;
  if (!result || result.runtimeError) {
    throw new Error('Lighthouse could not audit this page. Check public access and retry. No scores were produced.');
  }
  if (typeof result.fetchTime !== 'string' || !Number.isFinite(Date.parse(result.fetchTime))
    || typeof result.lighthouseVersion !== 'string' || !result.lighthouseVersion
    || !result.audits || typeof result.audits !== 'object') {
    throw new Error('PageSpeed returned an incomplete report. No scores are displayed.');
  }
  const finalUrl = qualityURL(result.finalDisplayedUrl || result.finalUrl);
  const scores = {};
  const findings = [];
  categories.forEach((name) => {
    const category = result.categories?.[name];
    if (typeof category?.score !== 'number' || !Number.isFinite(category.score)
      || category.score < 0 || category.score > 1 || !Array.isArray(category.auditRefs)
      || !category.auditRefs.length) {
      throw new Error(`PageSpeed did not return a valid ${name} score and audits. No scores are displayed.`);
    }
    scores[name] = Math.round(category.score * 100);
    category.auditRefs.forEach((ref) => {
      const audit = result.audits[ref.id];
      if (!audit || typeof audit.title !== 'string' || typeof audit.description !== 'string'
        || !Number.isFinite(ref.weight) || ref.weight < 0
        || !(audit.score === null || (typeof audit.score === 'number'
          && Number.isFinite(audit.score) && audit.score >= 0 && audit.score <= 1))) {
        throw new Error('PageSpeed returned incomplete audit findings. No scores are displayed.');
      }
      if (audit.score === 1 || audit.scoreDisplayMode === 'notApplicable') return;
      findings.push({
        category: name,
        title: audit.title,
        description: audit.description,
        value: typeof audit.displayValue === 'string' ? audit.displayValue : '',
        score: audit.score,
        weight: ref.weight,
        review: audit.score === null,
      });
    });
  });
  findings.sort((a, b) => Number(a.review) - Number(b.review)
    || (a.score ?? 1) - (b.score ?? 1) || b.weight - a.weight);
  return {
    url,
    finalUrl,
    device,
    target,
    scores,
    findings,
    checkedAt: result.fetchTime,
    version: result.lighthouseVersion,
    warnings: Array.isArray(result.runWarnings)
      ? result.runWarnings.filter((warning) => typeof warning === 'string') : [],
  };
}

export async function auditPage({
  page, device, target, apiKey = '', signal,
}) {
  const url = qualityURL(page);
  if (!['mobile', 'desktop'].includes(device) || !/^\d{1,3}$/.test(String(target))
    || Number(target) > 100) {
    throw new Error('Choose Mobile or Desktop and a whole-number target from 0 to 100.');
  }
  const endpoint = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
  endpoint.searchParams.set('url', url);
  endpoint.searchParams.set('strategy', device);
  categories.forEach((category) => endpoint.searchParams.append('category', category));
  let response;
  try {
    response = await fetch(endpoint.href, {
      headers: apiKey.trim() ? { 'x-goog-api-key': apiKey.trim() } : {},
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('Could not reach PageSpeed Insights. Check your connection and browser network restrictions.');
  }
  if (!response.ok) {
    const messages = {
      400: 'Check the public page URL and PageSpeed API key.',
      401: 'The PageSpeed API key was not accepted.',
      403: 'Enable the PageSpeed Insights API and check API key and origin restrictions.',
      429: 'PageSpeed quota or rate limit reached. Supply a PageSpeed API key or check its quota and retry later.',
    };
    throw new Error(`PageSpeed request failed (${response.status}). ${messages[response.status] || 'The service is unavailable. Retry later.'}`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('PageSpeed returned unreadable JSON. No scores are displayed.');
  }
  return qualityReport(payload, { url, device, target: Number(target) });
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export default function initQuality({ getDAContext, onBusy, showError }) {
  let daURL = '';
  let overridden = false;
  let controller;
  const inputs = ['quality-page', 'audit-device', 'audit-threshold', 'quality-api-key', 'quality-consent'];

  function invalidate() {
    get('quality-report').hidden = true;
    get('quality-findings').replaceChildren();
    get('quality-consent').checked = false;
    get('quality-status').textContent = 'No audit has run for this page and configuration.';
  }

  function refreshContext() {
    const nextURL = daPageURL(getDAContext());
    if (nextURL !== daURL && !overridden) {
      invalidate();
      get('quality-page').value = nextURL;
    }
    daURL = nextURL;
    get('quality-da-context').textContent = daURL
      ? 'Default: main-branch preview of the current DA document. Preview saved changes first, or enter another public URL. Unsaved editor changes are not audited.'
      : 'Enter a public preview or published page URL. Local and authenticated pages are not supported.';
  }

  function render(report) {
    categories.forEach((name) => {
      get(`quality-${name}`).textContent = report.scores[name];
      const meets = report.scores[name] >= report.target;
      const chip = get(`quality-${name}-target`);
      chip.textContent = `${meets ? 'Meets' : 'Below'} target ${report.target}`;
      chip.classList.toggle('attention', !meets);
    });
    get('quality-run-context').textContent = `Requested: ${report.url} / Audited: ${report.finalUrl} / ${report.device} / ${report.checkedAt} / Lighthouse ${report.version}`;
    get('quality-warnings').textContent = report.warnings.join(' ');
    get('quality-warnings').hidden = !report.warnings.length;
    report.findings.forEach((finding) => {
      const item = element('li', '');
      const details = element('div', '');
      details.append(
        element('h4', `${finding.category === 'seo' ? 'SEO' : 'Performance'} / ${finding.title}`),
        element('p', finding.description),
      );
      if (finding.value) details.append(element('p', finding.value));
      const priority = element('span', finding.review ? 'Review required' : `Audit score ${Math.round(finding.score * 100)}/100`);
      priority.className = 'priority-label';
      item.append(priority, details);
      get('quality-findings').append(item);
    });
    if (!report.findings.length) {
      get('quality-findings').append(element('li', 'No failed audits or review items were returned for these categories.'));
    }
    get('quality-report').hidden = false;
  }

  inputs.forEach((id) => {
    get(id).addEventListener('input', () => {
      if (id === 'quality-consent') return;
      if (id === 'quality-page') overridden = true;
      invalidate();
    });
  });
  get('quality-use-da').addEventListener('click', () => {
    overridden = false;
    invalidate();
    get('quality-page').value = daPageURL(getDAContext());
    refreshContext();
  });
  get('quality-clear').addEventListener('click', () => {
    get('quality-api-key').value = '';
    invalidate();
    get('quality-status').textContent = 'Audit report and PageSpeed API key cleared.';
  });
  get('quality-cancel').addEventListener('click', () => controller?.abort());
  get('quality-run').addEventListener('click', async () => {
    if (controller) return;
    if (!get('quality-consent').checked) {
      showError('Confirm permission to send this public URL to Google PageSpeed Insights.');
      return;
    }
    controller = new AbortController();
    const { signal } = controller;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 120000);
    const input = {
      page: get('quality-page').value.trim(),
      device: get('audit-device').value,
      target: get('audit-threshold').value.trim(),
      apiKey: get('quality-api-key').value,
      signal,
    };
    invalidate();
    onBusy(true);
    [...inputs, 'quality-run', 'quality-use-da', 'quality-clear'].forEach((id) => { get(id).disabled = true; });
    get('quality-cancel').hidden = false;
    get('quality-view').setAttribute('aria-busy', 'true');
    get('quality-status').textContent = 'Google is auditing the public page. This can take up to two minutes...';
    try {
      const report = await auditPage(input);
      signal.throwIfAborted();
      render(report);
      get('quality-status').textContent = 'Audit complete. Scores and findings are from this Lighthouse run. Nothing was written to Jira.';
    } catch (error) {
      get('quality-report').hidden = true;
      get('quality-status').textContent = signal.aborted
        ? `Audit ${timedOut ? 'timed out' : 'cancelled'}. No scores are displayed. Google may finish a run already started.`
        : 'Audit failed. No scores are displayed.';
      if (!signal.aborted) showError(error.message);
    } finally {
      clearTimeout(timeout);
      controller = undefined;
      [...inputs, 'quality-run', 'quality-use-da', 'quality-clear'].forEach((id) => { get(id).disabled = false; });
      get('quality-cancel').hidden = true;
      get('quality-view').setAttribute('aria-busy', 'false');
      onBusy(false);
    }
  });
  return {
    refreshContext,
    reset() {
      controller?.abort();
      overridden = false;
      get('quality-page').value = daPageURL(getDAContext());
      get('quality-api-key').value = '';
      invalidate();
      refreshContext();
    },
  };
}
