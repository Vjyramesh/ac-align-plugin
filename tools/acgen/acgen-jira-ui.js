import { documentText } from './acgen-jira.js';
import jiraDescriptionHTML from './acgen-jira-description.js';

const get = (id) => document.getElementById(id);

function options(id, placeholder, items, valueKey = 'id') {
  const select = get(id);
  const entries = items.map((item) => {
    if (item[valueKey] == null || typeof item.name !== 'string') {
      throw new Error('Jira returned invalid project, board, sprint, or issue type metadata.');
    }
    const label = valueKey === 'key' ? `${item.key} - ${item.name}` : item.name;
    return new Option(label, String(item[valueKey]));
  });
  select.replaceChildren(new Option(placeholder, ''), ...entries);
}

export default function initJiraWorkspace({ getConnection, runOperation }) {
  let busy = false;
  let selectedIssue;
  let listPage;
  let nextPage;
  let history = [];
  let listScope;
  let commentsPage;
  let loadDetails;

  const connection = () => {
    const current = getConnection();
    if (!current) throw new Error('Connect Jira in Settings first.');
    return current;
  };
  const has = (...names) => Boolean(getConnection()?.hasTool(...names));

  function scope() {
    const projectKey = get('dashboard-project').value;
    const sprintId = get('dashboard-scope').value === 'sprint' ? get('dashboard-sprint').value : undefined;
    if (!projectKey || (get('dashboard-scope').value === 'sprint' && !sprintId)) {
      throw new Error('Choose a project and, for sprint scope, a board and sprint in Settings.');
    }
    return { projectKey, sprintId };
  }

  function scopeReady() {
    return Boolean(get('dashboard-project').value
      && (get('dashboard-scope').value === 'project' || get('dashboard-sprint').value));
  }

  function updateControls(value = busy) {
    busy = value;
    const connected = Boolean(getConnection());
    const searchable = connected && scopeReady() && has('searchJiraIssuesUsingJql');
    ['dashboard-project', 'dashboard-scope', 'jira-projects-refresh'].forEach((id) => {
      get(id).disabled = busy || !connected;
    });
    get('jira-project-select').disabled = busy || !connected || get('jira-project-select').options.length < 2;
    get('dashboard-board').disabled = busy || get('dashboard-board').options.length < 2;
    get('dashboard-sprint').disabled = busy || get('dashboard-sprint').options.length < 2;
    ['dashboard-refresh', 'dashboard-apply', 'issues-refresh', 'issues-search', 'issue-search', 'issue-filter'].forEach((id) => {
      get(id).disabled = busy || !searchable;
    });
    get('issues-next').disabled = busy || !nextPage;
    get('issues-previous').disabled = busy || !history.length;
    document.querySelectorAll('[data-issue-key]').forEach((button) => { button.disabled = busy; });
    const locked = Boolean(selectedIssue && getConnection()?.writeLocks.has(selectedIssue.key));
    const editable = Boolean(selectedIssue && has('editJiraIssue') && selectedIssue.updated);
    get('issue-close').disabled = busy;
    get('issue-refresh').disabled = busy || !selectedIssue;
    get('issue-summary-edit').disabled = busy || !editable || locked;
    get('issue-description-replace').disabled = busy || !editable || locked;
    get('issue-description-edit').disabled = busy || !editable || locked || !get('issue-description-replace').checked;
    get('issue-save').disabled = busy || !editable || locked;
    get('issue-transition').disabled = busy || locked || get('issue-transition').options.length < 2;
    get('issue-transition-save').disabled = busy || locked || !selectedIssue?.updated
      || !has('transitionJiraIssue') || !get('issue-transition').value;
    const commentable = Boolean(selectedIssue?.updated && has('addOrEditJiraIssueComment', 'addCommentToJiraIssue'));
    get('issue-comment').disabled = busy || locked || !commentable;
    get('issue-comment-save').disabled = busy || locked || !commentable;
    get('issue-comments-next').disabled = busy || !commentsPage;
    get('issue-write-warning').hidden = !locked;
    get('issue-unlock').hidden = !locked;
    get('issue-unlock').disabled = busy;
  }

  function invalidate(message = 'Scope changed. Refresh overview and issues to load current Jira data.') {
    document.querySelectorAll('[data-progress-metric]').forEach((metric) => { metric.textContent = '--'; });
    get('dashboard-progress').hidden = true;
    get('dashboard-progress-summary').textContent = 'No current totals loaded.';
    get('dashboard-status').textContent = message;
    get('issue-results').replaceChildren();
    get('issues-status').textContent = message;
    listPage = undefined;
    nextPage = undefined;
    history = [];
    listScope = undefined;
    updateControls();
  }

  function scopeChanged() {
    get('dashboard-sprint-field').hidden = get('dashboard-scope').value !== 'sprint';
    get('dashboard-scope-label').textContent = get('dashboard-scope').value === 'sprint'
      ? 'SPRINT OVERVIEW' : 'PROJECT OVERVIEW';
    const selected = get(get('dashboard-scope').value === 'sprint' ? 'dashboard-sprint' : 'dashboard-project');
    get('dashboard-scope-title').textContent = selected.value ? selected.selectedOptions[0].textContent : 'Choose a Jira scope';
    get('dashboard-context').textContent = get('dashboard-project').value
      ? `${get('dashboard-project').value} / Jira MCP / Refresh required` : 'Not configured';
    invalidate();
  }

  function reset() {
    get('issue-dialog').close();
    selectedIssue = undefined;
    commentsPage = undefined;
    options('dashboard-project', 'Connect Jira first', []);
    options('jira-project-select', 'Connect Jira to load projects', []);
    options('dashboard-board', 'Choose a project first', []);
    options('dashboard-sprint', 'Choose a board first', []);
    options('issue-filter', 'All issue types', []);
    options('issue-transition', 'Load a ticket first', []);
    get('dashboard-scope').value = 'project';
    get('issue-search').value = '';
    get('issue-comment').value = '';
    get('issue-summary-edit').value = '';
    get('issue-description-edit').value = '';
    get('issue-description-replace').checked = false;
    get('issue-comments').replaceChildren();
    get('detail-key').removeAttribute('href');
    get('detail-key').textContent = '';
    get('issue-detail-title').textContent = 'Ticket details';
    ['detail-status', 'detail-assignee', 'detail-type', 'detail-updated', 'detail-description'].forEach((id) => {
      get(id).textContent = '';
    });
    document.querySelector('[data-selected-ticket]').textContent = 'No ticket selected. Choose a ticket from Jira work items.';
    get('jira-capabilities').textContent = 'Not connected.';
    scopeChanged();
    invalidate('Connect Jira in Settings, then choose a project or sprint.');
  }

  async function loadProjects() {
    const current = connection();
    options('jira-project-select', 'Projects not loaded; enter a key below', []);
    const capabilities = [
      ['Search', current.hasTool('searchJiraIssuesUsingJql')],
      ['Ticket details', current.hasTool('getJiraIssue')],
      ['Edit', current.hasTool('editJiraIssue')],
      ['Status changes', current.hasTool('transitionJiraIssue')],
      ['Comments', current.hasTool('addOrEditJiraIssueComment', 'addCommentToJiraIssue')],
      ['Sprint discovery', current.hasTool('listJiraBoards') && current.hasTool('listJiraBoardSprints')],
    ];
    get('jira-capabilities').textContent = capabilities.map(([name, available]) => `${name}: ${available ? 'available' : 'not exposed'}`).join(' / ');
    const projects = await current.projects();
    options('dashboard-project', projects.length ? 'Choose a project' : 'No accessible projects', projects, 'key');
    options('jira-project-select', projects.length ? 'Choose a project' : 'No accessible projects', projects, 'key');
    get('jira-project-select').value = get('jira-project').value;
    options('dashboard-board', 'Choose a project first', []);
    options('dashboard-sprint', 'Choose a board first', []);
    options('issue-filter', 'All issue types', []);
    scopeChanged();
  }

  async function projectChanged() {
    options('dashboard-board', 'Choose a project first', []);
    options('dashboard-sprint', 'Choose a board first', []);
    options('issue-filter', 'All issue types', []);
    scopeChanged();
    const projectKey = get('dashboard-project').value;
    if (!projectKey) return;
    if (has('listJiraBoards') && has('listJiraBoardSprints')) {
      const boards = await connection().boards(projectKey);
      options('dashboard-board', boards.length ? 'Choose a board' : 'No accessible boards', boards);
    }
    if (has('listJiraProjectIssueTypesMetadata')) {
      const types = await connection().issueTypes(projectKey);
      options('issue-filter', 'All issue types', types, 'name');
    }
  }

  async function refreshOverview() {
    get('dashboard-status').textContent = 'Loading all issue pages to calculate progress...';
    try {
      const counts = await connection().progress(scope());
      document.querySelectorAll('[data-progress-metric]').forEach((metric) => {
        metric.textContent = metric.dataset.progressMetric === 'percent'
          ? `${counts.percent}%` : counts[metric.dataset.progressMetric];
      });
      get('dashboard-progress').max = counts.total || 1;
      get('dashboard-progress').value = counts.done;
      get('dashboard-progress').hidden = false;
      get('dashboard-progress-summary').textContent = `${counts.done} of ${counts.total} accessible work items completed`;
      get('dashboard-status').textContent = `Loaded from Jira at ${new Date().toLocaleString()}. Refresh to fetch later changes.`;
      get('dashboard-context').textContent = `${get('dashboard-project').value} / Jira MCP / Issue-count completion`;
    } catch (error) {
      document.querySelectorAll('[data-progress-metric]').forEach((metric) => { metric.textContent = '--'; });
      get('dashboard-progress').hidden = true;
      get('dashboard-progress-summary').textContent = 'Progress unavailable.';
      get('dashboard-status').textContent = 'Could not load complete progress. No partial totals are displayed.';
      throw error;
    }
  }

  function renderIssues(items) {
    get('issue-results').replaceChildren(...items.map((issue) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'issue-row';
      button.dataset.issueKey = issue.key;
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-controls', 'issue-dialog');
      const meta = document.createElement('span');
      meta.className = 'issue-meta';
      meta.textContent = `${issue.key} / ${issue.status}`;
      const title = document.createElement('strong');
      title.textContent = issue.summary;
      const details = document.createElement('span');
      details.textContent = `${issue.type} / ${issue.assignee}`;
      button.append(meta, title, details);
      button.addEventListener('click', () => runOperation(() => loadDetails(issue.key)));
      return button;
    }));
  }

  async function refreshIssues(page, previous, query) {
    const selectedScope = query || {
      ...scope(), search: get('issue-search').value, issueType: get('issue-filter').value,
    };
    get('issues-status').textContent = 'Loading Jira issues...';
    try {
      const result = await connection().search(selectedScope, page);
      listPage = page;
      history = previous || [];
      nextPage = result.next;
      listScope = selectedScope;
      renderIssues(result.items);
      get('issues-status').textContent = result.items.length
        ? `Page ${history.length + 1}: ${result.items.length} issues. Fetched ${new Date().toLocaleTimeString()}.`
        : 'No accessible issues match this scope and search.';
    } catch (error) {
      get('issues-status').textContent = 'Issue loading failed. See the error message and try Refresh.';
      throw error;
    }
  }

  function dirty() {
    return Boolean(selectedIssue && (get('issue-summary-edit').value !== selectedIssue.summary
      || (get('issue-description-replace').checked && get('issue-description-edit').value !== selectedIssue.description)
      || get('issue-comment').value.trim()));
  }

  function canCloseIssue() {
    // eslint-disable-next-line no-alert -- Confirm discarding unsaved changes.
    return !dirty() || window.confirm('Discard unsaved ticket edits or comment text? No unsaved changes will be sent to Jira.');
  }

  async function loadComments(page) {
    const result = await connection().comments(selectedIssue.key, page);
    if (!page) get('issue-comments').replaceChildren();
    result.items.forEach((comment) => {
      const article = document.createElement('article');
      article.className = 'jira-comment';
      const heading = document.createElement('strong');
      heading.textContent = `${comment.author?.displayName || 'Jira user'} / ${comment.created || 'Date unavailable'}`;
      const text = document.createElement('p');
      text.className = 'jira-text';
      text.textContent = documentText(comment.body);
      article.append(heading, text);
      get('issue-comments').append(article);
    });
    commentsPage = result.next;
    get('issue-comments-status').textContent = get('issue-comments').childElementCount
      ? 'Comments fetched from Jira. Use Refresh ticket to check for updates.' : 'No comments returned.';
  }

  loadDetails = async (key) => {
    const issue = await connection().getIssue(key);
    selectedIssue = issue;
    get('detail-key').textContent = issue.key;
    get('detail-key').href = issue.url;
    get('issue-detail-title').textContent = issue.summary;
    get('detail-status').textContent = issue.status;
    get('detail-assignee').textContent = issue.assignee;
    get('detail-type').textContent = issue.type;
    get('detail-updated').textContent = issue.updated || 'Timestamp unavailable; writing is disabled.';
    get('detail-description').innerHTML = jiraDescriptionHTML(issue.descriptionContent);
    get('issue-summary-edit').value = issue.summary;
    get('issue-description-edit').value = issue.description;
    get('issue-description-replace').checked = false;
    get('issue-edit').open = false;
    get('issue-comment').value = '';
    get('issue-operation-status').textContent = `Fetched ${new Date().toLocaleString()}.`;
    document.querySelector('[data-selected-ticket]').textContent = `${issue.key} / ${issue.summary}`;
    options('issue-transition', 'Choose a transition', []);
    get('issue-transition-status').textContent = 'Transition listing is not exposed by this connection.';
    get('issue-comments').replaceChildren();
    commentsPage = undefined;
    get('issue-comments-status').textContent = 'Comment reading is not exposed by this connection.';
    if (!get('issue-dialog').open) get('issue-dialog').showModal();
    get('issue-detail-title').focus();
    if (has('listJiraIssueTransitions', 'getTransitionsForJiraIssue')) {
      try {
        const transitions = await connection().transitions(key);
        options('issue-transition', 'Choose a transition', transitions);
        get('issue-transition-status').textContent = transitions.length ? 'Only server-advertised transitions are listed.' : 'No transitions are currently available.';
      } catch (error) {
        get('issue-transition-status').textContent = error.message;
      }
    }
    if (has('listJiraIssueComments')) {
      try {
        await loadComments();
      } catch (error) {
        get('issue-comments-status').textContent = error.message;
      }
    }
  };

  async function write(action, operation) {
    const warning = 'The ticket will refresh after success, discarding any other unsaved edits or comment text.';
    // eslint-disable-next-line no-alert -- Confirm every Jira write.
    if (!window.confirm(`${action} on ${selectedIssue.key} at vjyramesh.atlassian.net?\n\n${warning}`)) return;
    await runOperation(async () => {
      let accepted = false;
      get('issue-operation-status').textContent = 'Submitting one confirmed Jira write. Do not retry until the result is known.';
      try {
        await operation();
        accepted = true;
        const { key } = selectedIssue;
        invalidate('A ticket was updated. Refresh overview and issues to fetch current data.');
        await loadDetails(key);
        get('issue-operation-status').textContent = `${action} completed. Ticket refreshed from Jira.`;
      } catch (error) {
        get('issue-operation-status').textContent = accepted
          ? 'Jira accepted the write, but refreshing failed. Refresh the ticket; do not repeat the write.'
          : 'Write not confirmed. If a request was sent, check Jira before allowing another write.';
        throw error;
      }
    });
  }

  get('jira-projects-refresh').addEventListener('click', () => runOperation(loadProjects));
  get('dashboard-project').addEventListener('change', () => runOperation(projectChanged));
  get('dashboard-scope').addEventListener('change', scopeChanged);
  get('dashboard-board').addEventListener('change', () => runOperation(async () => {
    options('dashboard-sprint', 'Choose a sprint', []);
    scopeChanged();
    if (get('dashboard-board').value) {
      const sprints = await connection().sprints(get('dashboard-board').value);
      options('dashboard-sprint', sprints.length ? 'Choose a sprint' : 'No accessible sprints', sprints);
    }
  }));
  get('dashboard-sprint').addEventListener('change', scopeChanged);
  get('dashboard-refresh').addEventListener('click', () => runOperation(refreshOverview));
  get('dashboard-apply').addEventListener('click', () => runOperation(async () => {
    await refreshOverview();
    await refreshIssues();
  }));
  ['issues-refresh', 'issues-search'].forEach((id) => {
    get(id).addEventListener('click', () => runOperation(() => refreshIssues()));
  });
  ['issue-search', 'issue-filter'].forEach((id) => {
    get(id).addEventListener(id === 'issue-search' ? 'input' : 'change', () => {
      nextPage = undefined;
      history = [];
      get('issue-results').replaceChildren();
      get('issues-status').textContent = 'Search filters changed. Click Search to fetch matching Jira issues.';
      updateControls();
    });
  });
  get('issue-search').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !busy) runOperation(() => refreshIssues());
  });
  get('issues-next').addEventListener('click', () => runOperation(() => refreshIssues(nextPage, [...history, listPage], listScope)));
  get('issues-previous').addEventListener('click', () => runOperation(() => refreshIssues(history.at(-1), history.slice(0, -1), listScope)));
  get('issue-refresh').addEventListener('click', () => {
    if (canCloseIssue()) runOperation(() => loadDetails(selectedIssue.key));
  });
  get('issue-description-replace').addEventListener('change', () => updateControls());
  get('issue-transition').addEventListener('change', () => updateControls());
  get('issue-save').addEventListener('click', () => write('Save ticket changes', () => connection().editIssue(selectedIssue, {
    summary: get('issue-summary-edit').value,
    ...(get('issue-description-replace').checked ? { description: get('issue-description-edit').value } : {}),
  })));
  get('issue-transition-save').addEventListener('click', () => write('Change status', () => connection().transitionIssue(selectedIssue, get('issue-transition').value)));
  get('issue-comment-save').addEventListener('click', () => write('Add comment', () => connection().addComment(selectedIssue, get('issue-comment').value)));
  get('issue-comments-next').addEventListener('click', () => runOperation(() => loadComments(commentsPage)));
  get('issue-unlock').addEventListener('change', (event) => {
    event.preventDefault();
    // eslint-disable-next-line no-alert -- Confirm review of an uncertain write.
    if (window.confirm('Have you checked the ticket and comments in Jira for the previous write? Allow another write only after checking for duplicates.')) {
      runOperation(async () => {
        await connection().acknowledgeWrite(selectedIssue.key);
        updateControls();
      });
    }
  });

  reset();
  return {
    reset,
    connected: loadProjects,
    updateControls,
    canCloseIssue,
    invalidate,
    selectedIssue: () => selectedIssue,
  };
}
