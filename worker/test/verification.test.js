import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { configuration } from '../config.js';
import createVerification from '../verification.js';
import { createJiraService } from '../jira.js';
import { createHandler } from '../http.js';

const publicOrigin = 'https://worker.example';
const pluginOrigin = 'https://da.live';
const sessionId = 'a'.repeat(64);
const env = {
  PUBLIC_ORIGIN: publicOrigin,
  PLUGIN_ORIGINS: pluginOrigin,
  SESSION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  VERIFICATION_PAGE_ORIGINS: 'https://main--ac-align-plugin--vjyramesh.aem.page',
  VERIFICATION_DAILY_LIMIT: '3',
};
const input = () => ({
  requestId: randomUUID(),
  url: `${env.VERIFICATION_PAGE_ORIGINS}/page`,
  apiKey: 'fixture-key',
  model: 'fixture-model',
  description: 'The heading is present.',
});
const storage = () => {
  const values = new Map();
  return {
    get: async (key) => values.get(key),
    put: async (key, value) => { values.set(key, structuredClone(value)); },
    transaction(action) { return action(this); },
  };
};

test('requires a valid origin-bound Jira session before starting or cancelling cloud verification', async () => {
  let runs = 0;
  let cancels = 0;
  const config = configuration(env);
  const store = {
    exclusive: async (id, action) => action(),
    read: async (id) => (id === sessionId ? {
      tokens: { access_token: 'fixture-private' }, cloudId: 'fixture-cloud', pluginOrigin,
    } : null),
  };
  const service = createJiraService(config, store, {
    verification: {
      run: async (id, body) => { runs += 1; return { requestId: body.requestId }; },
      cancel: async () => { cancels += 1; return { cancelled: true }; },
      status: () => ({ available: true, dailyLimit: 3 }),
    },
  });
  const handler = createHandler(config, service);
  const call = (path, session, origin = pluginOrigin) => handler(new Request(`${publicOrigin}${path}`, {
    method: 'POST',
    headers: {
      Origin: origin, Authorization: `Bearer ${session}`, 'Content-Type': 'application/json',
    },
    body: JSON.stringify(input()),
  }));
  assert.equal((await call('/verify', 'bad')).status, 401);
  assert.equal((await call('/site-audit', 'bad')).status, 401);
  assert.equal((await call('/site-audit', 'b'.repeat(64))).status, 401);
  assert.equal((await call('/verify', 'b'.repeat(64))).status, 401);
  assert.equal((await call('/verify/cancel', 'b'.repeat(64))).status, 401);
  assert.equal((await call('/verify', sessionId, 'https://untrusted.example')).status, 403);
  assert.equal(runs, 0);
  assert.equal(cancels, 0);
  assert.equal((await call('/verify', sessionId)).status, 200);
  assert.equal((await call('/verify/cancel', sessionId)).status, 200);
  assert.equal(runs, 1);
  assert.equal((await call('/site-audit', sessionId)).status, 200);
  assert.equal(runs, 2);
  assert.equal(cancels, 1);
});

test('browser site audits validate inputs before sharing the verification budget', async () => {
  const config = configuration({ ...env, VERIFICATION_DAILY_LIMIT: '1' });
  const db = storage();
  let audits = 0;
  const dependencies = {
    auditSite: async (body, options) => {
      audits += 1;
      assert.equal(body.kind, 'site-audit');
      assert.ok(options.signal);
      return { seo: { status: 'complete' } };
    },
    verifyPage: async () => assert.fail('Site audit must not call the Gemini verifier'),
  };
  const verifier = createVerification(config, db, {}, dependencies);
  const body = {
    requestId: randomUUID(),
    kind: 'site-audit',
    url: `${env.VERIFICATION_PAGE_ORIGINS}/page`,
    maxPages: 10,
  };
  await assert.rejects(
    verifier.run(sessionId, { ...body, maxPages: 11 }),
    (error) => error.status === 422,
  );
  await assert.rejects(
    verifier.run(sessionId, { ...body, url: 'https://untrusted.invalid/' }),
    (error) => error.status === 422,
  );
  assert.equal(audits, 0);
  assert.deepEqual(await verifier.run(sessionId, body), { seo: { status: 'complete' } });
  assert.equal(audits, 1);
  await assert.rejects(verifier.run(sessionId, input()), (error) => error.status === 429);
});

test('persists shared daily quotas across service restarts and does not launch for invalid destinations', async () => {
  const config = configuration({ ...env, VERIFICATION_DAILY_LIMIT: '1' });
  const db = storage();
  let runs = 0;
  const dependencies = { verifyPage: async () => { runs += 1; return { score: 100 }; } };
  const verifier = createVerification(config, db, {}, dependencies);
  await assert.rejects(
    verifier.run(sessionId, { ...input(), url: 'http://169.254.169.254/' }),
    (error) => error.status === 422,
  );
  assert.equal(runs, 0);
  assert.deepEqual(await verifier.run(sessionId, input()), { score: 100 });
  const restarted = createVerification(config, db, {}, dependencies);
  await assert.rejects(restarted.run(sessionId, input()), (error) => error.status === 429);
  assert.equal(runs, 1);
});

test('allows only one browser at a time and authenticates cancellation by session and request ID', async () => {
  const config = configuration(env);
  const db = storage();
  let observedSignal;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const verifier = createVerification(config, db, {}, {
    verifyPage: async (body, options) => {
      observedSignal = options.signal;
      started();
      await new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    },
  });
  const body = input();
  const operation = verifier.run(sessionId, body);
  const cancelled = assert.rejects(operation, (error) => error.status === 408);
  await ready;
  await assert.rejects(verifier.run(sessionId, input()), (error) => error.status === 409);
  const restarted = createVerification(config, db, {}, { verifyPage: async () => ({}) });
  await assert.rejects(restarted.run(sessionId, input()), (error) => error.status === 429);
  verifier.cancel('other-session', body.requestId);
  assert.equal(observedSignal.aborted, false);
  verifier.cancel(sessionId, body.requestId);
  await cancelled;
  assert.equal(observedSignal.aborted, true);
  const cancelledEarly = input();
  verifier.cancel(sessionId, cancelledEarly.requestId);
  await assert.rejects(verifier.run(sessionId, cancelledEarly), (error) => error.status === 409);
});

test('rejects non-public origin configuration and exposes no browser transport secrets', async () => {
  for (const origin of ['http://localhost:3000', 'https://127.0.0.1', 'https://metadata.internal']) {
    assert.throws(() => configuration({ ...env, VERIFICATION_PAGE_ORIGINS: origin }), /public HTTPS origins/);
  }
  const verifier = createVerification(configuration(env), storage(), {}, {
    verifyPage: async () => { throw new Error('private-browser-token'); },
  });
  await assert.rejects(verifier.run(sessionId, input()), (error) => error.status === 502
    && !error.message.includes('private-browser-token'));
  const unavailable = createVerification(configuration(env), storage(), undefined);
  await assert.rejects(unavailable.run(sessionId, input()), (error) => error.status === 503);
});
