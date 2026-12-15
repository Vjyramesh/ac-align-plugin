import { generateCriteria, formatCriteria, draftToHTML } from './acgen-api.js';
import { validateMeetingFile, readMeetingFile } from './acgen-file.js';
import {
  connectJira, restoreJira, rememberJiraSession, forgetJiraSession,
} from './acgen-jira.js';
import loadSpectrum from './acgen-spectrum.js';
import initJiraWorkspace from './acgen-jira-ui.js';
import initVerification from './acgen-verification.js';

const get = (id) => document.getElementById(id);
let actions;
let request;
let draftInputs;
let fileRevision = 0;
let jiraConnection;
let jiraBusy = false;
let jiraSignin;
let jiraAttempted = false;
let activeWorkspace = 'overview';
let settingsReturnWorkspace = 'overview';
let settingsReturnToCreation = false;
let jiraWorkspace;
let verification;
let verificationBusy = false;
let daContext;

const workspaces = {
  overview: ['Delivery overview', 'See sprint or project progress, then turn the next meeting decision into action.', 'OVERVIEW'],
  'work-items': ['Jira work items', 'View, review, and update Jira stories and tasks.', 'JIRA WORK ITEMS'],
  verification: ['AC verification', 'Compare a ticket with a selected page and review criterion-level evidence.', 'AC VERIFICATION'],
  quality: ['Page quality', 'Review Lighthouse and SEO health, then prioritize improvements.', 'PAGE QUALITY'],
  settings: ['Workspace settings', 'Manage the connections that power your delivery workflow.', 'SETTINGS'],
};

function showWorkspace(name, focus = true) {
  if (request || jiraBusy || verificationBusy) return;
  if (get('issue-dialog').open && !jiraWorkspace.canCloseIssue()) return;
  get('issue-dialog').close();
  get('create-dialog').close();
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
  if (focus) get('workspace-title').focus();
}

document.querySelectorAll('[data-workspace]').forEach((button) => {
  button.addEventListener('click', () => showWorkspace(button.dataset.workspace));
});

function closeIssue() {
  if (!request && !jiraBusy && !verificationBusy && jiraWorkspace.canCloseIssue()) get('issue-dialog').close();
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

function openCreation() {
  if (request || jiraBusy || verificationBusy) return;
  get('creation-messages').append(get('error'));
  get('create-dialog').showModal();
  get('create-title').focus();
}

get('open-create').addEventListener('click', openCreation);
get('create-close').addEventListener('click', () => get('create-dialog').close());
get('create-dialog').addEventListener('close', () => {
  if (!get('create-dialog').open) get('workspace-messages').append(get('error'));
});
get('create-dialog').addEventListener('cancel', (event) => {
  if (request || jiraBusy) event.preventDefault();
});
get('create-dialog').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    if (!request && !jiraBusy) get('create-dialog').close();
  }
});

function showError(message) {
  let container = 'workspace-messages';
  if (get('create-dialog').open) container = 'creation-messages';
  if (get('issue-dialog').open) container = 'issue-messages';
  get(container).append(get('error'));
  get('error').textContent = message;
  get('error').hidden = false;
  get('status').textContent = '';
}

function clearError() {
  get('error').textContent = '';
  get('error').hidden = true;
}

function showSettings(show) {
  if (request || jiraBusy || verificationBusy) return;
  if (show) {
    if (activeWorkspace !== 'settings') settingsReturnWorkspace = activeWorkspace;
    settingsReturnToCreation = get('create-dialog').open;
    get('settings-back').textContent = settingsReturnToCreation
      ? 'Back to AC creation' : `Back to ${workspaces[settingsReturnWorkspace][2].toLowerCase()}`;
  }
  showWorkspace(show ? 'settings' : settingsReturnWorkspace, false);
  if (show) get('settings-title').focus();
  else if (settingsReturnToCreation) {
    openCreation();
    get('jira-title').focus();
    settingsReturnToCreation = false;
  } else get('workspace-title').focus();
}

function setJiraStatus(message) {
  get('jira-status').textContent = message;
  get('jira-connection-summary').textContent = message;
}

get('open-settings').addEventListener('click', () => showSettings(true));
get('configure-overview').addEventListener('click', () => showSettings(true));
get('create-settings').addEventListener('click', () => showSettings(true));
get('settings-back').addEventListener('click', () => showSettings(false));

function currentInputs() {
  return JSON.stringify([
    get('project-title').value, fileRevision, get('model').value,
  ]);
}

function updateDraft() {
  const hasDraft = Boolean(get('draft').value.trim());
  const stale = draftInputs !== currentInputs();
  const busy = Boolean(request) || jiraBusy || verificationBusy;
  get('preview').innerHTML = draftToHTML(get('draft').value);
  get('stale').hidden = !stale;
  get('insert').disabled = !actions?.sendHTML || !hasDraft || busy || stale;
  get('copy').disabled = !hasDraft || busy;
  get('download').disabled = !hasDraft || busy;
  get('jira-create').disabled = !jiraConnection?.hasTool('createJiraIssue') || !hasDraft || busy || stale || jiraAttempted;
}

function setBusy() {
  const busy = Boolean(request) || jiraBusy || verificationBusy;
  get('inputs').disabled = busy;
  document.querySelectorAll('#inputs sp-textfield, #inputs sp-checkbox').forEach((field) => {
    field.disabled = busy;
  });
  get('generate').disabled = busy;
  get('clear').disabled = busy;
  get('draft').disabled = busy;
  get('open-settings').disabled = busy;
  get('settings-back').disabled = busy;
  ['open-create', 'create-close', 'create-settings', 'configure-overview'].forEach((id) => {
    get(id).disabled = busy;
  });
  document.querySelectorAll('[data-workspace]').forEach((button) => {
    button.disabled = busy;
  });
  get('cancel').hidden = !request;
  get('busy').hidden = !busy;
  get('jira-connect').disabled = busy || Boolean(jiraConnection);
  get('jira-disconnect').disabled = busy || !jiraConnection;
  get('jira-signin-cancel').hidden = !jiraSignin;
  get('jira-backend').disabled = busy || Boolean(jiraConnection);
  ['jira-project', 'jira-type', 'jira-summary', 'jira-consent', 'jira-unlock'].forEach((id) => {
    get(id).disabled = busy;
  });
  get('generate').textContent = request ? 'Generating...' : 'Generate acceptance criteria';
  get('results').setAttribute('aria-busy', String(busy));
  jiraWorkspace?.updateControls(busy);
  updateDraft();
}

async function runJiraOperation(operation) {
  if (request || jiraBusy || verificationBusy) return;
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

function validateFields(ids) {
  const invalid = ids.find((id) => !get(id).checkValidity());
  if (!invalid) return true;
  showError('Complete the required fields with valid values before continuing.');
  get(invalid).focus();
  return false;
}

get('generate').addEventListener('click', () => get('generate-form').requestSubmit());
get('generate-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (request || jiraBusy || verificationBusy) return;
  clearError();
  if (!validateFields(['api-key', 'model'])) return;
  if (!get('consent').checked) {
    showError('Confirm permission to send the selected file to Gemini.');
    get('consent').focus();
    return;
  }
  const controller = new AbortController();
  request = controller;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 90000);
  const submittedInputs = currentInputs();
  setBusy();
  get('status').textContent = 'Reading your file...';
  try {
    const documentPart = await readMeetingFile(get('meeting-file').files[0], controller.signal);
    controller.signal.throwIfAborted();
    get('status').textContent = 'Analyzing components, tasks, viewports, and design requirements...';
    const criteria = await generateCriteria({
      apiKey: get('api-key').value,
      model: get('model').value.trim(),
      title: get('project-title').value.trim(),
      documentPart,
      signal: controller.signal,
    });
    get('draft').value = formatCriteria(criteria);
    get('jira-consent').checked = false;
    if (!get('jira-summary').value.trim()) {
      get('jira-summary').value = criteria.title.slice(0, 255);
    }
    draftInputs = submittedInputs;
    get('results').hidden = false;
    get('status').textContent = 'Draft ready. Review and edit before inserting.';
    get('results-title').tabIndex = -1;
    get('results-title').focus();
  } catch (error) {
    if (controller.signal.aborted) {
      if (timedOut) showError('Processing took longer than 90 seconds. Try a smaller file or another model.');
      else get('status').textContent = 'Generation cancelled. Any previous draft is unchanged.';
    } else {
      showError(error.message);
    }
  } finally {
    clearTimeout(timer);
    request = undefined;
    setBusy();
  }
});

get('cancel').addEventListener('click', () => request?.abort());
get('draft').addEventListener('input', () => {
  get('jira-consent').checked = false;
  updateDraft();
});
get('inputs').addEventListener('input', (event) => {
  if (event.target.id !== 'consent' && event.target.id !== 'api-key') {
    get('jira-consent').checked = false;
  }
  if (!get('results').hidden) updateDraft();
});

get('meeting-file').addEventListener('change', () => {
  fileRevision += 1;
  get('jira-consent').checked = false;
  clearError();
  get('meeting-file').setCustomValidity('');
  const file = get('meeting-file').files[0];
  get('file-summary').textContent = 'No file selected.';
  if (file) {
    try {
      validateMeetingFile(file);
      get('file-summary').textContent = `${file.name} (${(file.size / 1024).toFixed(1)} KiB). Ready to generate.`;
    } catch (error) {
      get('meeting-file').setCustomValidity(error.message);
      get('file-summary').textContent = 'Choose a supported file to continue.';
      showError(error.message);
    }
  }
  updateDraft();
});

async function disconnectJira() {
  const previous = jiraConnection;
  jiraConnection = undefined;
  jiraWorkspace.reset();
  verification.reset();
  get('jira-consent').checked = false;
  setJiraStatus('Not connected. Connect Jira in Settings to sign in with Atlassian.');
  updateDraft();
  let storageError;
  try {
    forgetJiraSession();
  } catch (error) {
    storageError = error;
  }
  if (previous) await previous.close();
  if (storageError) throw storageError;
}

get('clear').addEventListener('click', async () => {
  if (request || jiraBusy || verificationBusy) return;
  jiraBusy = true;
  setBusy();
  clearError();
  try {
    await disconnectJira();
  } catch (error) {
    showError(`Jira was disconnected for this page, but cleanup could not be confirmed. ${error.message}`);
  }
  get('generate-form').reset();
  get('api-key').value = '';
  get('model').value = 'gemini-2.5-flash';
  get('project-title').value = '';
  get('consent').checked = false;
  get('draft').value = '';
  get('preview').replaceChildren();
  get('results').hidden = true;
  draftInputs = undefined;
  fileRevision += 1;
  get('meeting-file').setCustomValidity('');
  get('file-summary').textContent = 'No file selected.';
  ['jira-project', 'jira-type', 'jira-summary'].forEach((id) => { get(id).value = ''; });
  get('jira-consent').checked = false;
  get('jira-result').replaceChildren();
  get('status').textContent = 'File selection, API key, and draft cleared.';
  jiraBusy = false;
  setBusy();
  get('meeting-file').focus();
});

get('jira-connect').addEventListener('click', async () => {
  if (jiraBusy || request || verificationBusy || jiraConnection) return;
  clearError();
  if (!validateFields(['jira-backend'])) return;
  jiraBusy = true;
  jiraSignin = new AbortController();
  setBusy();
  setJiraStatus('Complete Atlassian sign-in in the pop-up window. No API token is needed.');
  try {
    jiraConnection = await connectJira(get('jira-backend').value.trim(), jiraSignin.signal);
    setJiraStatus('Connected to vjyramesh.atlassian.net. No issue has been created.');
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
  if (jiraBusy || request || verificationBusy) return;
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

get('jira-project-select').addEventListener('change', () => {
  get('jira-project').value = get('jira-project-select').value;
  get('jira-consent').checked = false;
});

['jira-project', 'jira-type', 'jira-summary'].forEach((id) => {
  get(id).addEventListener('input', () => {
    if (id === 'jira-project') get('jira-project-select').value = get(id).value;
    get('jira-consent').checked = false;
  });
});

get('jira-unlock').addEventListener('change', (event) => {
  if (!get('jira-unlock').checked) return;
  // Cancel the toggle so Spectrum resets both the host and its internal checkbox.
  event.preventDefault();
  runJiraOperation(async () => {
    await jiraConnection.acknowledgeWrite('create');
    jiraAttempted = false;
    get('jira-unlock').hidden = true;
    get('jira-consent').checked = false;
    get('jira-result').textContent = 'Another creation is allowed. Confirm the draft and destination again.';
    updateDraft();
  });
});

get('jira-create').addEventListener('click', async () => {
  if (request || jiraBusy || verificationBusy || jiraAttempted || !jiraConnection) return;
  clearError();
  if (draftInputs !== currentInputs() || !get('draft').value.trim()) {
    showError('Generate and review a draft for the current file first.');
    return;
  }
  if (!validateFields(['jira-project', 'jira-type', 'jira-summary'])) return;
  if (!get('jira-consent').checked) {
    showError('Confirm creating one Jira issue from the reviewed draft.');
    get('jira-consent').focus();
    return;
  }
  jiraBusy = true;
  setBusy();
  get('jira-result').textContent = 'Creating one issue. Do not retry until the result is known.';
  try {
    const issue = await jiraConnection.createIssue({
      projectKey: get('jira-project').value.trim(),
      issueType: get('jira-type').value.trim(),
      summary: get('jira-summary').value.trim(),
      draft: get('draft').value,
    });
    const link = document.createElement('a');
    link.href = issue.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = issue.key;
    get('jira-result').replaceChildren('Created ', link, '.');
    jiraWorkspace.invalidate('A Jira issue was created. Refresh overview and issues to fetch current data.');
  } catch (error) {
    get('jira-result').textContent = jiraConnection.attempted
      ? 'Creation not confirmed. Check Jira before trying again.' : 'No creation request was sent.';
    showError(error.message);
  } finally {
    jiraAttempted = jiraConnection.attempted;
    get('jira-unlock').hidden = !jiraAttempted;
    get('jira-consent').checked = false;
    jiraBusy = false;
    setBusy();
  }
});

get('insert').addEventListener('click', async () => {
  clearError();
  get('insert').disabled = true;
  try {
    if (!get('draft').value.trim() || draftInputs !== currentInputs()) {
      throw new Error('Regenerate criteria for the current file before inserting.');
    }
    const result = await actions.sendHTML(draftToHTML(get('draft').value));
    if (result?.ok === false) throw new Error('DA could not accept the content.');
    get('status').textContent = 'Insertion requested. Check the content at your cursor in DA before saving.';
  } catch (error) {
    showError(`Could not insert criteria. ${error.message}`);
  } finally {
    updateDraft();
  }
});

get('copy').addEventListener('click', async () => {
  clearError();
  try {
    await navigator.clipboard.writeText(get('draft').value);
    get('status').textContent = 'Draft copied.';
  } catch {
    showError('Clipboard access is unavailable. Open Edit draft and copy the text manually.');
  }
});

get('download').addEventListener('click', () => {
  clearError();
  const blob = new Blob([get('draft').value], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'acceptance-criteria.md';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  get('status').textContent = 'Draft download requested.';
});

async function connectToDA() {
  if (window.parent === window) return;
  get('connection').textContent = 'Connecting to the DA editor...';
  const timeout = setTimeout(() => {
    get('connection').textContent = 'DA connection not established. Copy and download are still available.';
  }, 10000);
  try {
    // eslint-disable-next-line import/no-unresolved -- Hosted by DA.
    const { default: sdk } = await import('https://da.live/nx/utils/sdk.js');
    ({ actions, context: daContext } = await sdk);
    verification.refreshContext();
    get('connection').textContent = 'Connected to DA. Insert your reviewed draft at the document cursor.';
    updateDraft();
  } catch {
    get('connection').textContent = 'DA connection failed. Copy and download are still available.';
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
    get('loading').hidden = true;
    get('app').inert = false;
    jiraWorkspace = initJiraWorkspace({
      getConnection: () => jiraConnection,
      runOperation: runJiraOperation,
    });
    verification = initVerification({
      getSelectedIssue: () => jiraWorkspace.selectedIssue(),
      getConnection: () => jiraConnection,
      getDAContext: () => daContext,
      onBusy: (busy) => {
        verificationBusy = busy;
        if (busy) clearError();
        setBusy();
      },
      showError,
    });
    verification.refreshContext();
    setBusy();
    connectToDA();
    await restoreJiraConnection();
  } catch {
    get('loading').textContent = 'The interface could not load. Check access to esm.sh and reload.';
    showError('Spectrum components could not load. Check access to esm.sh and reload the plugin.');
  }
}

init();
