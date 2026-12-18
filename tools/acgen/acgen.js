import {
  connectJira, restoreJira, rememberJiraSession, forgetJiraSession,
} from './acgen-jira.js';
import loadSpectrum from './acgen-spectrum.js';
import initJiraWorkspace from './acgen-jira-ui.js';
import initVerification from './acgen-verification.js';
import initQuality from './acgen-quality.js';
import initSiteAudit from './acgen-site-audit.js';

const get = (id) => document.getElementById(id);
let jiraConnection;
let jiraBusy = false;
let jiraSignin;
let activeWorkspace = 'overview';
let settingsReturnWorkspace = 'overview';
let jiraWorkspace;
let verification;
let quality;
let siteAudit;
let auditBusy = false;
let daContext;

const workspaces = {
  overview: ['Delivery overview', 'Review delivery progress and acceptance criteria for existing Jira work.', 'OVERVIEW'],
  'work-items': ['Jira work items', 'View, review, and update Jira stories and tasks.', 'JIRA WORK ITEMS'],
  verification: ['AC verification', 'Compare a ticket with a selected page and review criterion-level evidence.', 'AC VERIFICATION'],
  quality: ['Page quality', 'Review performance, WCAG-related accessibility, and multi-page technical SEO.', 'PAGE QUALITY'],
  settings: ['Workspace settings', 'Manage the connections that power your delivery workflow.', 'SETTINGS'],
};

function showWorkspace(name, focus = true) {
  if (jiraBusy || auditBusy) return;
  if (get('issue-dialog').open && !jiraWorkspace.canCloseIssue()) return;
  get('issue-dialog').close();
  document.querySelectorAll('.workspace-view').forEach((view) => {
    view.hidden = view.id !== `${name}-view`;
  });
  document.querySelectorAll('.workspace-nav [data-workspace]').forEach((button) => {
    if (button.dataset.workspace === name) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  const [title, description, eyebrow] = workspaces[name];
  get('workspace-title').textContent = title;
  get('workspace-description').textContent = description;
  get('workspace-eyebrow').textContent = `WORKSPACE / ${eyebrow}`;
  get('open-settings').setAttribute('aria-expanded', String(name === 'settings'));
  activeWorkspace = name;
  if (name === 'verification') verification?.refreshContext();
  if (name === 'quality') {
    quality?.refreshContext();
    siteAudit?.refreshContext();
  }
  if (focus) get('workspace-title').focus();
}

document.querySelectorAll('[data-workspace]').forEach((button) => {
  button.addEventListener('click', () => showWorkspace(button.dataset.workspace));
});

function closeIssue() {
  if (!jiraBusy && !auditBusy && jiraWorkspace.canCloseIssue()) get('issue-dialog').close();
}

get('issue-close').addEventListener('click', closeIssue);
get('issue-dialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  closeIssue();
});
get('issue-dialog').addEventListener('close', () => {
  if (!get('issue-dialog').open) get('workspace-messages').append(get('error'));
});
get('issue-dialog').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeIssue();
  }
});

function showError(message) {
  get(get('issue-dialog').open ? 'issue-messages' : 'workspace-messages').append(get('error'));
  get('error').textContent = message;
  get('error').hidden = false;
}

function clearError() {
  get('error').textContent = '';
  get('error').hidden = true;
}

function showSettings(show) {
  if (jiraBusy || auditBusy) return;
  if (show) {
    if (activeWorkspace !== 'settings') settingsReturnWorkspace = activeWorkspace;
    get('settings-back').textContent = `Back to ${workspaces[settingsReturnWorkspace][2].toLowerCase()}`;
  }
  showWorkspace(show ? 'settings' : settingsReturnWorkspace, false);
  get(show ? 'settings-title' : 'workspace-title').focus();
}

function setJiraStatus(message) {
  get('jira-status').textContent = message;
}

get('open-settings').addEventListener('click', () => showSettings(true));
get('configure-overview').addEventListener('click', () => showSettings(true));
get('settings-back').addEventListener('click', () => showSettings(false));

function setBusy() {
  const busy = jiraBusy || auditBusy;
  ['open-settings', 'settings-back', 'configure-overview'].forEach((id) => {
    get(id).disabled = busy;
  });
  document.querySelectorAll('[data-workspace]').forEach((button) => {
    button.disabled = busy;
  });
  get('jira-connect').disabled = busy || Boolean(jiraConnection);
  get('jira-disconnect').disabled = busy || !jiraConnection;
  get('jira-signin-cancel').hidden = !jiraSignin;
  ['quality-run', 'site-audit-run'].forEach((id) => { get(id).disabled = busy; });
  get('jira-backend').disabled = busy || Boolean(jiraConnection);
  jiraWorkspace?.updateControls(busy);
}

async function runJiraOperation(operation) {
  if (jiraBusy || auditBusy) return;
  jiraBusy = true;
  clearError();
  setBusy();
  try {
    await operation();
  } catch (error) {
    showError(error.message);
  } finally {
    jiraBusy = false;
    setBusy();
  }
}

async function disconnectJira() {
  const previous = jiraConnection;
  jiraConnection = undefined;
  jiraWorkspace.reset();
  verification.reset();
  quality.reset();
  siteAudit.reset();
  setJiraStatus('Not connected. Connect Jira in Settings to sign in with Atlassian.');
  let storageError;
  try {
    forgetJiraSession();
  } catch (error) {
    storageError = error;
  }
  if (previous) await previous.close();
  if (storageError) throw storageError;
}

get('jira-connect').addEventListener('click', async () => {
  if (jiraBusy || auditBusy || jiraConnection) return;
  clearError();
  if (!get('jira-backend').checkValidity()) {
    showError('Enter a valid Jira Worker URL before connecting.');
    get('jira-backend').focus();
    return;
  }
  jiraBusy = true;
  jiraSignin = new AbortController();
  setBusy();
  setJiraStatus('Complete Atlassian sign-in in the pop-up window. No API token is needed.');
  try {
    jiraConnection = await connectJira(get('jira-backend').value.trim(), jiraSignin.signal);
    setJiraStatus('Connected to vjyramesh.atlassian.net. Ready to review existing issues.');
    try {
      rememberJiraSession(jiraConnection);
    } catch (error) {
      showError(`Connected for this page only. ${error.message}`);
    }
  } catch (error) {
    setJiraStatus('Connection failed. Open Jira settings to check the connection.');
    showError(error.message);
  } finally {
    jiraBusy = false;
    jiraSignin = undefined;
    setBusy();
  }
  if (jiraConnection) await runJiraOperation(() => jiraWorkspace.connected());
});

get('jira-signin-cancel').addEventListener('click', () => jiraSignin?.abort());

get('jira-disconnect').addEventListener('click', async () => {
  if (jiraBusy || auditBusy) return;
  jiraBusy = true;
  setBusy();
  clearError();
  try {
    await disconnectJira();
  } catch (error) {
    showError(`Jira was disconnected for this page, but cleanup could not be confirmed. ${error.message}`);
  } finally {
    jiraBusy = false;
    setBusy();
  }
});

async function connectToDA() {
  if (window.parent === window) return;
  get('connection').textContent = 'Connecting to the DA editor...';
  const timeout = setTimeout(() => {
    get('connection').textContent = 'DA connection not established. Enter page URLs manually.';
  }, 10000);
  try {
    // eslint-disable-next-line import/no-unresolved -- Hosted by DA.
    const { default: sdk } = await import('https://da.live/nx/utils/sdk.js');
    ({ context: daContext } = await sdk);
    verification.refreshContext();
    quality.refreshContext();
    siteAudit.refreshContext();
    get('connection').textContent = 'Connected to DA. Review saved page previews against Jira acceptance criteria.';
  } catch {
    get('connection').textContent = 'DA connection failed. Enter page URLs manually.';
    showError('Could not load the DA SDK. Check your connection and reopen the plugin.');
  } finally {
    clearTimeout(timeout);
  }
}

async function restoreJiraConnection() {
  jiraBusy = true;
  setBusy();
  try {
    const restored = await restoreJira();
    if (!restored) return;
    jiraConnection = restored;
    get('jira-backend').value = restored.client.origin;
    setJiraStatus('Connected to vjyramesh.atlassian.net. Session restored after reload.');
  } catch (error) {
    setJiraStatus('Saved Jira session could not be restored. Check the error or connect Jira again.');
    showError(error.message);
  } finally {
    jiraBusy = false;
    setBusy();
  }
  if (jiraConnection) await runJiraOperation(() => jiraWorkspace.connected());
}

async function init() {
  try {
    await loadSpectrum();
    await Promise.all([...document.querySelectorAll('sp-textfield, sp-checkbox')]
      .map((field) => field.updateComplete));
    jiraWorkspace = initJiraWorkspace({
      getConnection: () => jiraConnection,
      runOperation: runJiraOperation,
    });
    const onBusy = (busy) => {
      auditBusy = busy;
      if (busy) clearError();
      setBusy();
    };
    verification = initVerification({
      getSelectedIssue: () => jiraWorkspace.selectedIssue(),
      getConnection: () => jiraConnection,
      getDAContext: () => daContext,
      onBusy,
      showError,
    });
    quality = initQuality({ getDAContext: () => daContext, onBusy, showError });
    siteAudit = initSiteAudit({
      getConnection: () => jiraConnection,
      getDAContext: () => daContext,
      onBusy,
      showError,
    });
    verification.refreshContext();
    quality.refreshContext();
    siteAudit.refreshContext();
    setBusy();
    get('loading').hidden = true;
    get('app').inert = false;
    connectToDA();
    await restoreJiraConnection();
  } catch (error) {
    get('loading').hidden = false;
    get('loading').textContent = 'The interface could not initialize. Reload the plugin.';
    showError(`Could not initialize the workspace. ${error.message}`);
  }
}

init();
