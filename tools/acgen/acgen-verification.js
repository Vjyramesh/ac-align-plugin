const get = (id) => document.getElementById(id);

export function daPageURL(context) {
  if (!context || typeof context.org !== 'string' || typeof context.repo !== 'string'
    || !/^[a-z0-9-]+$/i.test(context.org) || !/^[a-z0-9-]+$/i.test(context.repo)
    || typeof context.path !== 'string' || !context.path.startsWith('/')
    || /[?#\\]/.test(context.path) || context.path.startsWith('//')) return '';
  const path = context.path.replace(/\.html$/, '').replace(/\/index$/, '/');
  return new URL(path, `https://main--${context.repo}--${context.org}.aem.page`).href;
}

export function verificationURL(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP(S) preview or published page URL without credentials.');
  }
  url.hash = '';
  return url.href;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export default function initVerification({
  getSelectedIssue, getConnection, getDAContext, onBusy, showError,
}) {
  let fingerprint;
  let daURL = '';
  let overridden = false;
  let controller;
  const inputs = ['verification-page', 'verification-api-key', 'verification-model', 'verification-consent', 'verification-navigation'];

  function invalidate() {
    get('verification-report').hidden = true;
    get('verification-captures').replaceChildren();
    get('verification-viewport-reports').replaceChildren();
    ['met', 'missing', 'incorrect', 'unverifiable'].forEach((status) => {
      get(`verification-${status}`).replaceChildren();
    });
    get('verification-status').textContent = 'Verification not run for the current issue and page.';
    get('verification-consent').checked = false;
  }

  function updateLink() {
    get('verification-open-page').hidden = true;
    try {
      get('verification-open-page').href = verificationURL(get('verification-page').value.trim());
      get('verification-open-page').hidden = false;
    } catch {
      get('verification-open-page').removeAttribute('href');
    }
  }

  function refreshContext() {
    const issue = getSelectedIssue();
    const next = issue ? JSON.stringify([issue.key, issue.updated, issue.description]) : '';
    const nextURL = daPageURL(getDAContext());
    if (fingerprint !== next || daURL !== nextURL) invalidate();
    fingerprint = next;
    daURL = nextURL;
    if (!overridden) get('verification-page').value = daURL;
    get('verification-da-context').textContent = daURL
      ? 'Default: main-branch preview of the current DA document. Override for another branch or custom domain. Preview saved changes in DA first; unsaved editor changes are not checked.'
      : 'No DA document context is available. Enter the preview or published URL of the page to check.';
    get('verification-run').disabled = Boolean(controller) || !issue;
    updateLink();
  }

  function renderReport(report, issue) {
    if (!Number.isInteger(report.score) || report.score < 0 || report.score > 100
      || !Array.isArray(report.findings) || !report.findings.length
      || !Array.isArray(report.captures) || !report.captures.length
      || !Array.isArray(report.viewportReports)) {
      throw new Error('The Cloudflare verifier returned an invalid report. No score is displayed.');
    }
    const labels = {
      met: 'Taken care of',
      missing: 'Not implemented',
      incorrect: 'Implemented incorrectly',
      unverifiable: 'Could not verify',
      not_applicable: 'Not applicable',
    };
    const captureGroups = new Map();
    if (report.viewportReports.length !== 3
        || new Set(report.viewportReports.map((item) => item.id)).size !== 3) {
      throw new Error('The verifier did not return all three viewport reports.');
    }
    report.viewportReports.forEach((viewport) => {
      if (!['desktop', 'tablet', 'mobile'].includes(viewport.id)
          || (viewport.score !== null && (!Number.isInteger(viewport.score)
            || viewport.score < 0 || viewport.score > 100))
          || !Array.isArray(viewport.findings)
          || viewport.findings.length !== report.findings.length) {
        throw new Error('The verifier returned an invalid viewport report.');
      }
      const section = element('section');
      section.append(element('h4', `${viewport.label} (${viewport.width} x ${viewport.height})`));
      section.append(element('p', viewport.score === null
        ? 'Score: Not applicable' : `AC score: ${viewport.score} / 100`));
      const list = element('ul');
      viewport.findings.forEach((finding) => {
        if (!Object.hasOwn(labels, finding.status)) throw new Error('Invalid viewport finding.');
        list.append(element('li', `${labels[finding.status]}: ${finding.criterion} ${finding.evidence} Evidence: ${finding.evidenceIds.join(', ')}`));
      });
      section.append(list);
      get('verification-viewport-reports').append(section);
      const group = element('section');
      group.append(element('h4', `${viewport.label} browser evidence`));
      captureGroups.set(viewport.id, group);
      get('verification-captures').append(group);
    });
    report.findings.forEach((finding) => {
      if (!Object.hasOwn(labels, finding.status) || typeof finding.criterion !== 'string'
        || typeof finding.evidence !== 'string' || typeof finding.recommendation !== 'string'
        || !Array.isArray(finding.evidenceIds)) {
        throw new Error('The verifier returned an invalid criterion finding.');
      }
      const item = element('li');
      item.append(
        element('strong', finding.criterion),
        element('p', finding.evidence),
        element('p', `Evidence: ${finding.evidenceIds.join(', ')}`),
      );
      if (finding.recommendation) item.append(element('p', `Next step: ${finding.recommendation}`));
      get(`verification-${finding.status}`).append(item);
    });
    Object.entries(labels).forEach(([status, label]) => {
      if (status === 'not_applicable') return;
      const list = get(`verification-${status}`);
      get(`verification-${status}-title`).textContent = `${label} (${list.children.length})`;
      if (!list.children.length) list.append(element('li', 'None.'));
    });
    report.captures.forEach((capture, index) => {
      if (typeof capture.screenshot !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(capture.screenshot)) {
        throw new Error('The verifier returned invalid screenshot evidence.');
      }
      const details = element('details');
      details.open = index === 0;
      details.append(element('summary', `${capture.id}: ${capture.label}`));
      const image = element('img');
      image.alt = `${capture.label} (${capture.viewport.width} by ${capture.viewport.height})`;
      image.src = `data:image/jpeg;base64,${capture.screenshot}`;
      image.loading = 'lazy';
      details.append(image);
      if (capture.assertions?.length) {
        const list = element('ul');
        capture.assertions.forEach((check) => {
          let outcome = check.passed ? 'Passed' : 'Failed';
          if (check.passed === null) outcome = 'Could not measure';
          list.append(element('li', `${outcome}: ${check.selector} ${check.property}; expected ${check.expected}; ${check.error || `observed ${check.actual}`}`));
        });
        details.append(list);
      }
      details.querySelector('summary').textContent += ` (${capture.viewport.width} x ${capture.viewport.height})`;
      if (captureGroups.size && !captureGroups.has(capture.viewportId)) {
        throw new Error('Screenshot evidence has an invalid viewport run.');
      }
      captureGroups.get(capture.viewportId).append(details);
    });
    get('verification-score').textContent = report.score;
    get('verification-summary').textContent = `${report.findings.filter((item) => item.status === 'met').length} of ${report.findings.length} extracted criteria met across all applicable viewports.`;
    get('verification-run-context').textContent = `${issue.key} / ${report.url} / ${report.checkedAt}`;
    get('verification-network-note').textContent = `${report.blockedRequests} requests blocked by read-only/origin restrictions. Affected functionality cannot be proven.`;
    get('verification-report').hidden = false;
  }

  inputs.forEach((id) => {
    get(id).addEventListener('input', () => {
      if (id === 'verification-consent') return;
      if (id === 'verification-page') {
        overridden = true;
        updateLink();
      }
      invalidate();
    });
  });
  get('verification-use-da').addEventListener('click', () => {
    overridden = false;
    invalidate();
    refreshContext();
  });
  get('verification-cancel').addEventListener('click', () => controller?.abort());
  get('verification-run').addEventListener('click', async () => {
    if (controller) return;
    const selected = getSelectedIssue();
    if (!selected) {
      showError('Select a Jira issue before verifying.');
      return;
    }
    if (!get('verification-consent').checked) {
      showError('Confirm permission to send this issue and page evidence to Gemini.');
      return;
    }
    controller = new AbortController();
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), 190000);
    onBusy(true);
    inputs.forEach((id) => { get(id).disabled = true; });
    get('verification-use-da').disabled = true;
    get('verification-run').disabled = true;
    get('verification-cancel').hidden = false;
    invalidate();
    get('verification-status').textContent = 'Refreshing the selected Jira issue and running desktop, tablet, and mobile AC checks. This can take up to three minutes...';
    let cancelRemote;
    try {
      const url = verificationURL(get('verification-page').value.trim());
      const apiKey = get('verification-api-key').value.trim();
      const model = get('verification-model').value.trim();
      if (!apiKey || !/^[A-Za-z0-9._-]+$/.test(model)) {
        throw new Error('Enter a Gemini key and a valid model ID.');
      }
      const connection = getConnection();
      const issue = await connection.getIssue(selected.key);
      signal.throwIfAborted();
      if (!issue.description.trim()) throw new Error('The selected Jira issue has no description or mapped acceptance criteria.');
      const requestId = crypto.randomUUID();
      cancelRemote = () => {
        connection.cancelVerification(requestId).catch(() => {
          showError('Stopped waiting, but Cloudflare cancellation could not be confirmed. The remote run is capped at three minutes.');
        });
      };
      signal.addEventListener('abort', cancelRemote, { once: true });
      const report = await connection.verifyPage({
        url,
        apiKey,
        model,
        description: issue.description,
        requestId,
        allowNavigation: get('verification-navigation').checked,
      }, signal);
      signal.throwIfAborted();
      renderReport(report, issue);
      get('verification-status').textContent = 'Verification complete. Review AI judgments and every extracted criterion against the ticket. Nothing was written to Jira.';
    } catch (error) {
      get('verification-report').hidden = true;
      get('verification-status').textContent = signal.aborted
        ? 'Verification cancelled or timed out. No score was produced.'
        : `Verification failed. No score was produced. ${error.message}`;
      if (!signal.aborted) showError(error.message);
    } finally {
      clearTimeout(timeout);
      if (cancelRemote) signal.removeEventListener('abort', cancelRemote);
      controller = undefined;
      inputs.forEach((id) => { get(id).disabled = false; });
      get('verification-use-da').disabled = false;
      get('verification-cancel').hidden = true;
      onBusy(false);
      get('verification-run').disabled = !getSelectedIssue();
    }
  });
  return {
    refreshContext,
    reset() {
      controller?.abort();
      fingerprint = undefined;
      overridden = false;
      get('verification-page').value = '';
      get('verification-api-key').value = '';
      invalidate();
      refreshContext();
    },
  };
}
