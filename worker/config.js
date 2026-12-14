import { Buffer } from 'node:buffer';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export function origin(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use an HTTPS origin, or an HTTP loopback origin for development.');
  }
  return url.origin;
}

export function configuration(env) {
  if (!env.PUBLIC_ORIGIN) throw new HttpError(503, 'Set PUBLIC_ORIGIN to the deployed Worker origin.');
  const publicOrigin = origin(env.PUBLIC_ORIGIN);
  if (!env.PLUGIN_ORIGINS) throw new HttpError(503, 'Set PLUGIN_ORIGINS to the exact plugin origins.');
  const allowedOrigins = new Set(env.PLUGIN_ORIGINS.split(',').map((value) => origin(value.trim())));
  const site = origin(env.JIRA_SITE || 'https://vjyramesh.atlassian.net');
  if (!new URL(site).hostname.endsWith('.atlassian.net') || !site.startsWith('https:')) {
    throw new Error('JIRA_SITE must be a Jira Cloud HTTPS origin.');
  }
  const key = env.SESSION_ENCRYPTION_KEY;
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key)
    || Buffer.from(key, 'base64').length !== 32) {
    throw new HttpError(503, 'Configure SESSION_ENCRYPTION_KEY as a Worker secret containing 32 random base64-encoded bytes.');
  }
  return {
    publicOrigin,
    allowedOrigins,
    site,
    encryptionKey: Buffer.from(key, 'base64'),
    callback: `${publicOrigin}/oauth/callback`,
    cookieName: publicOrigin.startsWith('https:') ? '__Host-acgen-jira-oauth' : 'acgen-jira-oauth',
  };
}
