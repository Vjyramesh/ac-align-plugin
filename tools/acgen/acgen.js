import { generateCriteria, formatCriteria, draftToHTML } from './acgen-api.js';

const get = (id) => document.getElementById(id);
let actions;
let request;
let draftInputs;

function showError(message) {
  get('error').textContent = message;
  get('error').hidden = false;
  get('status').textContent = '';
}

function clearError() {
  get('error').textContent = '';
  get('error').hidden = true;
}

function currentInputs() {
  return JSON.stringify([
    get('project-title').value, get('notes').value, get('design-context').value, get('model').value,
  ]);
}

function updateDraft() {
  const hasDraft = Boolean(get('draft').value.trim());
  const stale = draftInputs !== currentInputs();
  get('preview').innerHTML = draftToHTML(get('draft').value);
  get('stale').hidden = !stale;
  get('insert').disabled = !actions?.sendHTML || !hasDraft || Boolean(request) || stale;
  get('copy').disabled = !hasDraft || Boolean(request);
  get('download').disabled = !hasDraft || Boolean(request);
}

function setBusy(busy) {
  get('inputs').disabled = busy;
  get('generate').disabled = busy;
  get('clear').disabled = busy;
  get('draft').disabled = busy;
  get('cancel').hidden = !busy;
  get('generate').textContent = busy ? 'Generating...' : 'Generate acceptance criteria';
  get('results').setAttribute('aria-busy', String(busy));
  updateDraft();
}

get('generate-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (request) return;
  clearError();
  const controller = new AbortController();
  request = controller;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 90000);
  const submittedInputs = currentInputs();
  setBusy(true);
  get('status').textContent = 'Analyzing components, tasks, viewports, and design requirements...';
  try {
    const criteria = await generateCriteria({
      apiKey: get('api-key').value,
      model: get('model').value.trim(),
      title: get('project-title').value.trim(),
      notes: get('notes').value.trim(),
      designContext: get('design-context').value.trim(),
      signal: controller.signal,
    });
    get('draft').value = formatCriteria(criteria);
    draftInputs = submittedInputs;
    get('results').hidden = false;
    get('status').textContent = 'Draft ready. Review and edit before inserting.';
    get('results-title').tabIndex = -1;
    get('results-title').focus();
  } catch (error) {
    if (controller.signal.aborted) {
      if (timedOut) showError('Gemini took longer than 90 seconds. Try fewer notes or another model.');
      else get('status').textContent = 'Generation cancelled. Any previous draft is unchanged.';
    } else {
      showError(error.message);
    }
  } finally {
    clearTimeout(timer);
    request = undefined;
    setBusy(false);
  }
});

get('cancel').addEventListener('click', () => request?.abort());
get('draft').addEventListener('input', updateDraft);
get('inputs').addEventListener('input', () => {
  if (!get('results').hidden) updateDraft();
});

get('clear').addEventListener('click', () => {
  get('generate-form').reset();
  get('api-key').value = '';
  get('draft').value = '';
  get('preview').replaceChildren();
  get('results').hidden = true;
  draftInputs = undefined;
  clearError();
  get('status').textContent = 'Notes, API key, and draft cleared.';
  get('notes').focus();
});

get('use-selection').addEventListener('click', async () => {
  clearError();
  const button = get('use-selection');
  button.disabled = true;
  try {
    const html = await actions.getSelection();
    const selected = new DOMParser().parseFromString(html, 'text/html');
    selected.querySelectorAll('script, style').forEach((element) => element.remove());
    selected.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, br').forEach((element) => {
      element.append(selected.createTextNode('\n'));
    });
    const text = selected.body.textContent.trim();
    if (!text) throw new Error('Select meeting notes in the DA document first.');
    if (text.length > 60000) throw new Error('The selection exceeds 60,000 characters. Select fewer notes.');
    get('notes').value = text;
    updateDraft();
    get('status').textContent = 'DA selection imported. Review it before sending to Gemini.';
  } catch (error) {
    showError(`Could not import selection. ${error.message || String(error)}`);
  } finally {
    button.disabled = !actions?.getSelection;
  }
});

get('insert').addEventListener('click', async () => {
  clearError();
  get('insert').disabled = true;
  try {
    if (!get('draft').value.trim() || draftInputs !== currentInputs()) {
      throw new Error('Regenerate criteria for the current notes before inserting.');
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
    get('use-selection').disabled = !actions?.getSelection;
    updateDraft();
  } catch {
    get('connection').textContent = 'DA connection failed. Copy and download are still available.';
    showError('Could not load the DA SDK. Check your connection and reopen the plugin.');
  } finally {
    clearTimeout(timeout);
  }
}

connectToDA();
