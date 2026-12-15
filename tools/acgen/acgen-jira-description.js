import { draftToHTML } from './acgen-api.js';

function escapeHTML(value) {
  return String(value ?? '').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function linkHTML(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return label;
  }
  if (!['https:', 'http:', 'mailto:'].includes(url.protocol) || url.username || url.password) {
    return label;
  }
  return `<a href="${escapeHTML(url.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

export default function jiraDescriptionHTML(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return '<p>No description.</p>';
  if (typeof value === 'string') return draftToHTML(value);
  const unsupported = new Set();
  function render(node) {
    const attrs = node.attrs || {};
    if (node.type === 'text') {
      return (node.marks || []).reduce((text, mark) => {
        const tags = {
          strong: 'strong', em: 'em', strike: 's', underline: 'u', code: 'code',
        };
        if (Object.hasOwn(tags, mark.type)) return `<${tags[mark.type]}>${text}</${tags[mark.type]}>`;
        if (mark.type === 'link') return linkHTML(mark.attrs?.href, text);
        if (mark.type === 'subsup' && ['sub', 'sup'].includes(mark.attrs?.type)) {
          return `<${mark.attrs.type}>${text}</${mark.attrs.type}>`;
        }
        if (['textColor', 'backgroundColor'].includes(mark.type)
          && /^#[\da-f]{6}$/i.test(mark.attrs?.color)) {
          const property = mark.type === 'textColor' ? 'color' : 'background-color';
          return `<span style="${property}:${mark.attrs.color}">${text}</span>`;
        }
        unsupported.add(mark.type);
        return text;
      }, escapeHTML(node.text));
    }
    if (node.type === 'hardBreak') return '<br>';
    if (node.type === 'rule') return '<hr>';
    if (node.type === 'mention') return `<span class="jira-mention">${escapeHTML(attrs.text || 'Mention')}</span>`;
    if (node.type === 'emoji') return escapeHTML(attrs.text || attrs.shortName || 'Emoji');
    if (node.type === 'status') return `<span class="jira-status">${escapeHTML(attrs.text || 'Status')}</span>`;
    if (['inlineCard', 'blockCard'].includes(node.type)) {
      return linkHTML(attrs.url, escapeHTML(attrs.url || 'Jira link'));
    }
    if (node.type === 'media') {
      unsupported.add('attachment preview');
      return `<span class="jira-attachment">Attachment: ${escapeHTML(attrs.alt || 'view in Jira')}</span>`;
    }
    const content = (node.content || []).map(render).join('');
    if (node.type === 'doc') return content;
    if (node.type === 'paragraph') return `<p>${content || '<br>'}</p>`;
    if (node.type === 'heading') {
      const level = Number.isInteger(attrs.level) && attrs.level >= 1 && attrs.level <= 6
        ? attrs.level : 3;
      return `<h${level}>${content}</h${level}>`;
    }
    if (node.type === 'orderedList') {
      const start = Number.isInteger(attrs.order) && attrs.order > 0 ? attrs.order : 1;
      return `<ol start="${start}">${content}</ol>`;
    }
    const tags = {
      bulletList: 'ul', listItem: 'li', blockquote: 'blockquote', tableRow: 'tr',
    };
    if (Object.hasOwn(tags, node.type)) return `<${tags[node.type]}>${content}</${tags[node.type]}>`;
    if (node.type === 'codeBlock') return `<pre><code>${content}</code></pre>`;
    if (node.type === 'table') return `<div class="jira-table-scroll"><table><tbody>${content}</tbody></table></div>`;
    if (['tableHeader', 'tableCell'].includes(node.type)) {
      const tag = node.type === 'tableHeader' ? 'th' : 'td';
      const span = (name) => (Number.isInteger(attrs[name]) && attrs[name] > 0 && attrs[name] <= 100
        ? ` ${name}="${attrs[name]}"` : '');
      return `<${tag}${span('colspan')}${span('rowspan')}>${content}</${tag}>`;
    }
    if (node.type === 'panel') return `<aside class="jira-panel">${content}</aside>`;
    if (['expand', 'nestedExpand'].includes(node.type)) {
      return `<details open><summary>${escapeHTML(attrs.title || 'Details')}</summary>${content}</details>`;
    }
    if (node.type === 'taskList') return `<ul class="jira-task-list">${content}</ul>`;
    if (node.type === 'taskItem') {
      const done = attrs.state === 'DONE';
      return `<li><span class="jira-task-state" role="img" aria-label="${done ? 'Complete' : 'Incomplete'}">${done ? '[x]' : '[ ]'}</span><div>${content}</div></li>`;
    }
    if (['mediaSingle', 'mediaGroup'].includes(node.type)) return content;
    unsupported.add(node.type || 'unknown');
    return content || '<span class="jira-attachment">Unsupported Jira content</span>';
  }

  const html = render(value);
  const notice = unsupported.size
    ? '<p class="hint">Some Jira formatting or attachments cannot be previewed. Use the ticket link to view the original in Jira.</p>'
    : '';
  return `${html || '<p>No description.</p>'}${notice}`;
}
