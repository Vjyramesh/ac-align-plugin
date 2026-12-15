import { Buffer } from 'node:buffer';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export function origin(value) {
  const url = new URL(value);
  const local = LOOPBACK_HOSTS.has(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use an HTTPS origin, or an HTTP loopback origin for development.');
  }
  return url.origin;
}

export function allowsPluginOrigin(config, value) {
  if (config.allowedOrigins.has(value)) return true;
  let url;
  try {
    if (origin(value) !== value) return false;
    url = new URL(value);
  } catch {
    return false;
  }
  if (config.allowLocalOrigins && LOOPBACK_HOSTS.has(url.hostname)) return true;
  if (!config.aemProject || url.protocol !== 'https:' || url.port) return false;
  const [site, ...domain] = url.hostname.split('.');
  const suffix = `--${config.aemProject}`;
  return ['aem.page', 'aem.live', 'preview.da.live', 'live.da.live'].includes(domain.join('.'))
    && site.endsWith(suffix) && /^[a-z0-9][a-z0-9-]*$/.test(site.slice(0, -suffix.length));
}

function verificationOrigins(value = '') {
  return new Set(value.split(',').map((item) => item.trim()).filter(Boolean).map((item) => {
    const parsed = new URL(origin(item));
    if (parsed.protocol !== 'https:' || !parsed.hostname.includes('.')
      || /^[\d.]+$/.test(parsed.hostname) || parsed.hostname.startsWith('[')
      || /(?:^|\.)(?:localhost|local|internal)$/.test(parsed.hostname)) {
      throw new HttpError(503, 'Verification origins must be explicit public HTTPS origins, not local hosts or IP addresses.');
    }
    return parsed.origin;
  }));
}

export function configuration(env) {
  if (!env.PUBLIC_ORIGIN) throw new HttpError(503, 'Set PUBLIC_ORIGIN to the deployed Worker origin.');
  const publicOrigin = origin(env.PUBLIC_ORIGIN);
  if (!env.PLUGIN_ORIGINS) throw new HttpError(503, 'Set PLUGIN_ORIGINS to the exact plugin origins.');
  const allowedOrigins = new Set(env.PLUGIN_ORIGINS.split(',').map((value) => origin(value.trim())));
  const localOrigins = env.ALLOW_LOCAL_PLUGIN_ORIGINS || 'false';
  if (!['true', 'false'].includes(localOrigins)) {
    throw new HttpError(503, 'ALLOW_LOCAL_PLUGIN_ORIGINS must be "true" or "false".');
  }
  const aemProject = env.PLUGIN_AEM_PROJECT || '';
  if (aemProject && !/^[a-z0-9][a-z0-9-]*--[a-z0-9][a-z0-9-]*$/.test(aemProject)) {
    throw new HttpError(503, 'PLUGIN_AEM_PROJECT must be a lowercase repository--owner identifier.');
  }
  const site = origin(env.JIRA_SITE || 'https://vjyramesh.atlassian.net');
  if (!new URL(site).hostname.endsWith('.atlassian.net') || !site.startsWith('https:')) {
    throw new Error('JIRA_SITE must be a Jira Cloud HTTPS origin.');
  }
  const key = env.SESSION_ENCRYPTION_KEY;
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key)
    || Buffer.from(key, 'base64').length !== 32) {
    throw new HttpError(503, 'Configure SESSION_ENCRYPTION_KEY as a Worker secret containing 32 random base64-encoded bytes.');
  }
  const dailyLimit = env.VERIFICATION_DAILY_LIMIT || '3';
  if (!/^\d+$/.test(dailyLimit) || Number(dailyLimit) < 1 || Number(dailyLimit) > 100) {
    throw new HttpError(503, 'VERIFICATION_DAILY_LIMIT must be an integer from 1 to 100.');
  }
  return {
    publicOrigin,
    allowedOrigins,
    allowLocalOrigins: localOrigins === 'true',
    aemProject,
    site,
    encryptionKey: Buffer.from(key, 'base64'),
    verificationOrigins: verificationOrigins(env.VERIFICATION_PAGE_ORIGINS),
    verificationAssetOrigins: verificationOrigins(env.VERIFICATION_ASSET_ORIGINS),
    verificationDailyLimit: Number(dailyLimit),
    callback: `${publicOrigin}/oauth/callback`,
    cookieName: publicOrigin.startsWith('https:') ? '__Host-acgen-jira-oauth' : 'acgen-jira-oauth',
  };
}
