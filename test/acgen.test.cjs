const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');

let api;
let files;
before(async () => {
  const source = await readFile(new URL('../tools/acgen/acgen-api.js', `file://${__filename}`), 'utf8');
  api = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const fileSource = await readFile(new URL('../tools/acgen/acgen-file.js', `file://${__filename}`), 'utf8');
  files = await import(`data:text/javascript;base64,${Buffer.from(fileSource).toString('base64')}`);
});

function fixture() {
  return {
    title: 'Product hero',
    components: [{
      name: 'Hero',
      details: 'Title, image, and CTA',
      tasks: [{ title: 'Build hero', acceptanceCriteria: ['CTA opens the agreed destination.'] }],
      viewports: ['Mobile', 'Tablet', 'Desktop'].map((viewport) => ({
        viewport, criteria: ['TBD - confirm layout.'],
      })),
      designs: ['Figma frame: Hero'],
      openQuestions: ['What are the breakpoints?'],
    }],
    openQuestions: [],
  };
}

const params = {
  apiKey: 'test-key-not-a-secret',
  model: 'gemini-test',
  documentPart: { text: 'Build a hero with a CTA.' },
};

test('generates structured criteria and formats component, task, design and viewport sections', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
    assert.equal(options.headers['x-goog-api-key'], params.apiKey);
    assert.ok(!url.includes(params.apiKey));
    const body = JSON.parse(options.body);
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(body.contents[0].parts[1], params.documentPart);
    return Response.json({
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ text: JSON.stringify(fixture()) }] },
      }],
    });
  });
  const result = await api.generateCriteria(params);
  const draft = api.formatCriteria(result);
  ['## 1. Hero', '#### 1.1 Build hero', '#### Mobile', '#### Tablet', '#### Desktop',
    '### Design details', 'Figma frame: Hero', '### Open questions'].forEach((text) => {
    assert.ok(draft.includes(text), text);
  });
});

test('rejects invalid input and incomplete output instead of producing an empty success', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Must not call fetch');
  });
  await assert.rejects(api.generateCriteria({ ...params, documentPart: undefined }), /meeting document/);
  await assert.rejects(api.generateCriteria({ ...params, documentPart: { text: ' ' } }), /meeting document/);
  await assert.rejects(api.generateCriteria({
    ...params, documentPart: { text: 'a'.repeat(60001) },
  }), /60,000/);
  await assert.rejects(api.generateCriteria({ ...params, model: '../other?key=x' }), /valid Gemini/);
  assert.equal(fetchMock.mock.callCount(), 0);
  const missingViewport = fixture();
  missingViewport.components[0].viewports.pop();
  assert.throws(() => api.validateCriteria(missingViewport), /incomplete/);
  const missingCriteria = fixture();
  missingCriteria.components[0].tasks[0].acceptanceCriteria = [];
  assert.throws(() => api.validateCriteria(missingCriteria), /incomplete/);
  assert.throws(() => api.validateCriteria({ title: 'Empty', components: [], openQuestions: [] }), /incomplete/);
  assert.doesNotThrow(() => api.validateCriteria({
    title: 'Needs clarification', components: [], openQuestions: ['Which components are in scope?'],
  }));
});

test('reads PDFs byte-for-byte and sends inline PDF data rather than text', async (t) => {
  const bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 128, 255])]);
  const part = await files.readMeetingFile(new File([bytes], 'NOTES.PDF'));
  assert.equal(part.inlineData.mimeType, 'application/pdf');
  assert.deepEqual(Buffer.from(part.inlineData.data, 'base64'), bytes);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    assert.deepEqual(body.contents[0].parts[1], part);
    return Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(fixture()) }] } }],
    });
  });
  await api.generateCriteria({ ...params, documentPart: part });
});

test('rejects unsupported, empty, oversized and disguised files before any network request', async () => {
  assert.throws(() => files.validateMeetingFile(undefined), /Choose a PDF/);
  assert.throws(() => files.validateMeetingFile(new File(['notes'], 'notes.doc')), /Choose a PDF/);
  assert.throws(() => files.validateMeetingFile(new File([], 'notes.pdf')), /empty/);
  assert.throws(() => files.validateMeetingFile({ name: 'notes.pdf', size: files.MAX_FILE_BYTES + 1 }), /10 MiB/);
  assert.doesNotThrow(() => files.validateMeetingFile({ name: 'notes.pdf', size: files.MAX_FILE_BYTES }));
  await assert.rejects(files.readMeetingFile(new File(['not PDF'], 'notes.pdf')), /not a valid PDF/);
  await assert.rejects(files.readMeetingFile(new File(['not DOCX'], 'notes.docx')), /not a readable DOCX/);
  await assert.rejects(files.readMeetingFile({
    name: 'notes.pdf', size: 10, arrayBuffer: async () => { throw new Error('read failure'); },
  }), /Could not read the selected file/);
});

test('extracts Word text locally and surfaces unreadable, empty and oversized document errors', async (t) => {
  const docx = new File([new Uint8Array([0x50, 0x4b, 3, 4])], 'notes.docx');
  globalThis.window = {};
  t.after(() => { delete globalThis.window; });
  await assert.rejects(files.readMeetingFile(docx), /Word reader could not load/);
  let value = '  Hero requirements\n\nCTA tasks  ';
  globalThis.window.mammoth = {
    extractRawText: async ({ arrayBuffer }) => {
      assert.equal(arrayBuffer.byteLength, docx.size);
      return { value };
    },
  };
  assert.deepEqual(await files.readMeetingFile(docx), { text: 'Hero requirements\n\nCTA tasks' });
  value = ' ';
  await assert.rejects(files.readMeetingFile(docx), /no readable text/);
  value = 'a'.repeat(60001);
  await assert.rejects(files.readMeetingFile(docx), /60,000/);
  globalThis.window.mammoth.extractRawText = async () => { throw new Error('bad ZIP'); };
  await assert.rejects(files.readMeetingFile(docx), /damaged or encrypted/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(files.readMeetingFile(docx, controller.signal), { name: 'AbortError' });
});

test('surfaces quota, blocked, truncated, malformed, and network failures without exposing provider messages', async (t) => {
  const responses = [
    new Response('sensitive provider error', { status: 429 }),
    Response.json({ promptFeedback: { blockReason: 'SAFETY' } }),
    Response.json({ candidates: [{ finishReason: 'MAX_TOKENS' }] }),
    Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'not json' }] } }] }),
    new Response('not json'),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (const expected of [/quota/, /blocked/, /complete/, /valid JSON/, /unreadable/]) {
    await assert.rejects(api.generateCriteria(params), expected);
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('network'); });
  await assert.rejects(api.generateCriteria(params), /Could not reach Gemini/);
});

test('propagates cancellation and renders untrusted draft text as inert HTML', async (t) => {
  const controller = new AbortController();
  controller.abort();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    options.signal.throwIfAborted();
  });
  await assert.rejects(api.generateCriteria({ ...params, signal: controller.signal }), { name: 'AbortError' });
  const html = api.draftToHTML('# <img src=x onerror=alert(1)>\n- <script>bad()</script>\n\nPlain & safe');
  assert.equal(html, '<h1>&lt;img src=x onerror=alert(1)&gt;</h1>\n<ul>\n<li>&lt;script&gt;bad()&lt;/script&gt;</li>\n</ul>\n<p>Plain &amp; safe</p>');
  const multiline = fixture();
  multiline.components[0].tasks[0].title = 'Title\n# injected heading';
  assert.ok(api.formatCriteria(multiline).includes('Title # injected heading'));
});
