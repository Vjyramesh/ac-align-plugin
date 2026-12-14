const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');

let render;
before(async () => {
  const source = await readFile(new URL('../tools/acgen/acgen-jira-description.js', `file://${__filename}`), 'utf8');
  ({ default: render } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`));
});

const text = (value, marks = []) => ({ type: 'text', text: value, marks });
const node = (type, content = [], attrs = {}) => ({ type, content, attrs });

test('preserves Jira headings, nested lists, formatting, and whitespace in code', () => {
  const html = render(node('doc', [
    node('heading', [text('Acceptance criteria')], { level: 2 }),
    node('orderedList', [
      node('listItem', [
        node('paragraph', [text('Required', [{ type: 'strong' }, { type: 'em' }])]),
        node('bulletList', [node('listItem', [node('paragraph', [text('Nested item')])])]),
      ]),
    ], { order: 3 }),
    node('codeBlock', [text('const value = "<safe>";\n  run(value);')]),
  ]));
  assert.match(html, /<h2>Acceptance criteria<\/h2>/);
  assert.match(html, /<ol start="3"><li><p><em><strong>Required<\/strong><\/em><\/p><ul><li>/);
  assert.match(html, /<pre><code>const value = &quot;&lt;safe&gt;&quot;;\n  run\(value\);<\/code><\/pre>/);
});

test('renders rich tables, panels, tasks, mentions, and expandable sections', () => {
  const html = render(node('doc', [
    node('table', [node('tableRow', [
      node('tableHeader', [node('paragraph', [text('Criterion')])], { colspan: 2 }),
      node('tableCell', [node('paragraph', [text('Works')])], { rowspan: 2 }),
    ])]),
    node('panel', [node('paragraph', [text('Check accessibility')])]),
    node('taskList', [node('taskItem', [text('Reviewed')], { state: 'DONE' })]),
    node('mention', [], { text: '@Reviewer' }),
    node('expand', [node('paragraph', [text('Evidence')])], { title: 'More details' }),
  ]));
  assert.match(html, /<th colspan="2"><p>Criterion<\/p><\/th><td rowspan="2">/);
  assert.match(html, /<aside class="jira-panel">/);
  assert.match(html, /aria-label="Complete">\[x\]<\/span><div>Reviewed<\/div>/);
  assert.match(html, /class="jira-mention">@Reviewer<\/span>/);
  assert.match(html, /<details open><summary>More details<\/summary>/);
});

test('escapes content and attributes, rejects executable links and unsafe formatting attributes', () => {
  const html = render(node('doc', [
    node('heading', [text('<img src=x onerror=alert(1)>')], { level: '2 onclick=alert(1)' }),
    node('paragraph', [
      text('bad', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]),
      text('data', [{ type: 'link', attrs: { href: 'data:text/html,test' } }]),
      text('safe', [{ type: 'link', attrs: { href: 'https://example.com/?q="<test>"' } }]),
      text('color', [{ type: 'textColor', attrs: { color: 'red;position:fixed' } }]),
    ]),
    node('expand', [], { title: '<script>bad</script>' }),
    node('table', [node('tableRow', [node('tableCell', [], { colspan: '" onclick="bad' })])]),
  ]));
  assert.ok(!/<(?:img|script)\b/.test(html));
  assert.ok(!html.includes('href="javascript:') && !html.includes('href="data:'));
  assert.ok(!html.includes('style=') && !html.includes('colspan='));
  assert.match(html, /<h3>&lt;img/);
  assert.match(html, /rel="noopener noreferrer">safe<\/a>/);
  assert.match(html, /<summary>&lt;script&gt;bad&lt;\/script&gt;<\/summary>/);
});

test('keeps plain text literal and labels unsupported content and attachments without loading them', () => {
  assert.equal(render('Line one\n<script>literal</script>'),
    '<div class="jira-text">Line one\n&lt;script&gt;literal&lt;/script&gt;</div>');
  const html = render(node('doc', [
    node('extension', [text('Keep this content')]),
    node('mediaSingle', [node('media', [], { alt: 'Screenshot.png', url: 'https://example.com/image' })]),
  ]));
  assert.match(html, /Keep this content/);
  assert.match(html, /Attachment: Screenshot.png/);
  assert.match(html, /cannot be previewed/);
  assert.ok(!html.includes('<img') && !html.includes('https://example.com/image'));
  assert.equal(render(null), '<p>No description.</p>');
  assert.equal(render('  '), '<p>No description.</p>');
});
