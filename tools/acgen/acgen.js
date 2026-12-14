import { generateCriteria, formatCriteria, draftToHTML } from './acgen-api.js';
import { validateMeetingFile, readMeetingFile } from './acgen-file.js';
import { connectJira } from './acgen-jira.js';
import loadSpectrum from './acgen-spectrum.js';

const get = (id) => document.getElementById(id);
let actions;
let request;
let draftInputs;
let fileRevision = 0;
let jiraConnection;
let jiraBusy = false;
let jiraAttempted = false;

function showError(message) {
  get('error').textContent = message;
  get('error').hidden = false;
  get('status').textContent = '';
}

function clearError() {
  get('error').textContent = '';
  get('error').hidden = true;
}

function showSettings(show) {
  if (request || jiraBusy) return;
  get('settings-view').hidden = !show;
  get('ticket-view').hidden = show;
  get('open-settings').setAttribute('aria-expanded', String(show));
  get(show ? 'settings-title' : 'jira-title').focus();
}

function setJiraStatus(message) {
  get('jira-status').textContent = message;
  get('jira-connection-summary').textContent = message;
}

get('open-settings').addEventListener('click', () => showSettings(true));
get('settings-back').addEventListener('click', () => showSettings(false));

function currentInputs() {
  return JSON.stringify([
    get('project-title').value, fileRevision, get('model').value,
  ]);
}

function updateDraft() {
  const hasDraft = Boolean(get('draft').value.trim());
  const stale = draftInputs !== currentInputs();
  const busy = Boolean(request) || jiraBusy;
  get('preview').innerHTML = draftToHTML(get('draft').value);
  get('stale').hidden = !stale;
  get('insert').disabled = !actions?.sendHTML || !hasDraft || busy || stale;
  get('copy').disabled = !hasDraft || busy;
  get('download').disabled = !hasDraft || busy;
  get('jira-create').disabled = !jiraConnection || !hasDraft || busy || stale || jiraAttempted;
}

function setBusy() {
  const busy = Boolean(request) || jiraBusy;
  get('inputs').disabled = busy;
  document.querySelectorAll('#inputs sp-textfield, #inputs sp-checkbox').forEach((field) => {
    field.disabled = busy;
  });
  get('generate').disabled = busy;
  get('clear').disabled = busy;
  get('draft').disabled = busy;
  get('open-settings').disabled = busy;
  get('settings-back').disabled = busy;
  get('cancel').hidden = !request;
  get('busy').hidden = !busy;
  get('jira-connect').disabled = busy || Boolean(jiraConnection);
  get('jira-disconnect').disabled = busy;
  ['jira-email', 'jira-token'].forEach((id) => {
    get(id).disabled = busy || Boolean(jiraConnection);
  });
  ['jira-project', 'jira-type', 'jira-summary', 'jira-consent', 'jira-unlock'].forEach((id) => {
    get(id).disabled = busy;
  });
  get('generate').textContent = request ? 'Generating...' : 'Generate acceptance criteria';
  get('results').setAttribute('aria-busy', String(busy));
  updateDraft();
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
  if (request || jiraBusy) return;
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
  get('jira-email').value = '';
  get('jira-token').value = '';
  get('jira-consent').checked = false;
  setJiraStatus('Not connected. Open Jira settings to configure the connection. Credentials cleared.');
  updateDraft();
  if (previous) await previous.close();
}

get('clear').addEventListener('click', async () => {
  if (request || jiraBusy) return;
  jiraBusy = true;
  setBusy();
  clearError();
  try {
    await disconnectJira();
  } catch {
    showError('Credentials cleared locally, but the Jira connection could not close cleanly. Reload the plugin.');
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
  if (jiraBusy || request || jiraConnection) return;
  clearError();
  if (!validateFields(['jira-email', 'jira-token'])) return;
  jiraBusy = true;
  setBusy();
  setJiraStatus('Connecting to Atlassian MCP and checking site access...');
  try {
    jiraConnection = await connectJira(get('jira-email').value, get('jira-token').value);
    get('jira-token').value = '';
    setJiraStatus('Connected to vjyramesh.atlassian.net. No issue has been created.');
  } catch (error) {
    setJiraStatus('Connection failed. Open Jira settings to check the connection.');
    showError(error.message);
  } finally {
    jiraBusy = false;
    setBusy();
  }
});

get('jira-disconnect').addEventListener('click', async () => {
  if (jiraBusy || request) return;
  jiraBusy = true;
  setBusy();
  clearError();
  try {
    await disconnectJira();
  } catch {
    showError('Credentials cleared locally, but the Jira connection could not close cleanly. Reload the plugin.');
  } finally {
    jiraBusy = false;
    setBusy();
  }
});

['jira-project', 'jira-type', 'jira-summary'].forEach((id) => {
  get(id).addEventListener('input', () => { get('jira-consent').checked = false; });
});

get('jira-unlock').addEventListener('change', (event) => {
  if (!get('jira-unlock').checked) return;
  // Cancel the toggle so Spectrum resets both the host and its internal checkbox.
  event.preventDefault();
  jiraAttempted = false;
  if (jiraConnection) jiraConnection.attempted = false;
  get('jira-unlock').hidden = true;
  get('jira-consent').checked = false;
  get('jira-result').textContent = 'Another creation is allowed. Confirm the draft and destination again.';
  updateDraft();
});

get('jira-create').addEventListener('click', async () => {
  if (request || jiraBusy || jiraAttempted || !jiraConnection) return;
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
    ({ actions } = await sdk);
    get('connection').textContent = 'Connected to DA. Insert your reviewed draft at the document cursor.';
    updateDraft();
  } catch {
    get('connection').textContent = 'DA connection failed. Copy and download are still available.';
    showError('Could not load the DA SDK. Check your connection and reopen the plugin.');
  } finally {
    clearTimeout(timeout);
  }
}

async function init() {
  try {
    await loadSpectrum();
    await Promise.all([...document.querySelectorAll('sp-textfield, sp-checkbox')]
      .map((field) => field.updateComplete));
    get('loading').hidden = true;
    get('app').inert = false;
    setBusy();
    connectToDA();
  } catch {
    get('loading').textContent = 'The interface could not load. Check access to esm.sh and reload.';
    showError('Spectrum components could not load. Check access to esm.sh and reload the plugin.');
  }
}

init();
