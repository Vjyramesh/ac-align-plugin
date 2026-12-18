import { HttpError } from './config.js';
import { VerificationError, validateVerificationInput, verifyPage } from './verification-core.js';
import { auditSite, validateSiteAuditInput } from './site-audit.js';

const requestIdentifier = (value) => typeof value === 'string'
  && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const BUDGET_KEY = 'verification-budget:v1';

export default function createVerification(config, storage, binding, dependencies = {}) {
  const runPage = dependencies.verifyPage || verifyPage;
  const runSiteAudit = dependencies.auditSite || auditSite;
  const launchBrowser = dependencies.launch;
  let active;
  const cancelled = new Map();
  const status = () => ({
    available: Boolean(binding && config.verificationOrigins.size),
    dailyLimit: config.verificationDailyLimit,
  });

  function cancel(sessionId, requestId) {
    if (!requestIdentifier(requestId)) throw new HttpError(400, 'Invalid verification request ID.');
    for (const [key, expiresAt] of cancelled) {
      if (expiresAt <= Date.now()) cancelled.delete(key);
    }
    cancelled.set(`${sessionId}:${requestId}`, Date.now() + 190000);
    if (active?.sessionId === sessionId && active.requestId === requestId) {
      active.controller.abort();
    }
    return { cancelled: true };
  }

  async function run(sessionId, input, requestSignal) {
    if (!requestIdentifier(input.requestId)) throw new HttpError(400, 'Invalid verification request ID.');
    if (!status().available) throw new HttpError(503, 'Cloudflare browser verification is not configured. Deploy the BROWSER binding and allowed page origins.');
    if (active) throw new HttpError(409, 'Another verification is running. Wait before retrying.');
    if (cancelled.has(`${sessionId}:${input.requestId}`)) throw new HttpError(409, 'Verification was cancelled.');
    const siteAudit = input.kind === 'site-audit';
    try {
      if (siteAudit) validateSiteAuditInput(input, config.verificationOrigins);
      else validateVerificationInput(input, config.verificationOrigins);
    } catch (error) {
      if (error instanceof VerificationError) throw new HttpError(422, error.message);
      throw error;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      ...(requestSignal ? [requestSignal] : []),
    ]);
    active = { sessionId, requestId: input.requestId, controller };
    const timeout = setTimeout(() => controller.abort(), 180000);
    let reserved = false;
    try {
      await storage.transaction(async (transaction) => {
        const now = Date.now();
        const today = new Date(now).toISOString().slice(0, 10);
        const previous = await transaction.get(BUDGET_KEY);
        if (previous?.activeUntil > now) throw new HttpError(429, 'A previous browser verification is still reserved. Wait three minutes before retrying.');
        const count = previous?.day === today ? previous.count : 0;
        if (count >= config.verificationDailyLimit) {
          throw new HttpError(429, 'The shared daily verification limit has been reached. Try again after midnight UTC.');
        }
        await transaction.put(BUDGET_KEY, {
          day: today, count: count + 1, requestId: input.requestId, activeUntil: now + 190000,
        });
      });
      reserved = true;
      signal.throwIfAborted();
      const runBrowser = siteAudit ? runSiteAudit : runPage;
      return await runBrowser(input, {
        allowedOrigins: config.verificationOrigins,
        assetOrigins: config.verificationAssetOrigins,
        signal,
        launch: launchBrowser,
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (signal.aborted) throw new HttpError(408, 'Verification cancelled or exceeded three minutes. No score was produced.');
      console.error('Cloudflare verification failed', { type: error.name });
      if (error instanceof VerificationError) throw new HttpError(422, error.message);
      throw new HttpError(502, 'Cloudflare could not complete browser verification. Check Browser Rendering availability, account quota, and page access.');
    } finally {
      clearTimeout(timeout);
      try {
        if (reserved) {
          await storage.transaction(async (transaction) => {
            const budget = await transaction.get(BUDGET_KEY);
            if (budget?.requestId === input.requestId) {
              await transaction.put(BUDGET_KEY, { ...budget, activeUntil: 0 });
            }
          });
        }
      } finally {
        active = undefined;
      }
    }
  }
  return {
    run,
    cancel,
    status,
    disconnect(sessionId) {
      if (active?.sessionId === sessionId) cancel(sessionId, active.requestId);
    },
  };
}
