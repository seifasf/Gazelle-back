import { config } from '../../config/index.js';
import Settings from '../../models/Settings.js';
import logger from '../../utils/logger.js';
import { maskSecret } from '../shopify/credentials.js';

const DEFAULT_BASE = 'https://api.turuq.co/api/v1';

/** @type {{ apiKey: string } | null} */
let cachedCreds = null;
let cachedCredsAt = 0;

/** Strip whitespace / wrapping quotes common when pasting into Render env UI. */
export function cleanTuruqSecret(value) {
  let s = String(value ?? '').trim();
  if (
    (s.startsWith('"') && s.endsWith('"'))
    || (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  if (/^bearer\s+/i.test(s)) s = s.replace(/^bearer\s+/i, '').trim();
  return s;
}

function envCredentials() {
  return {
    apiKey: cleanTuruqSecret(config.TURUQ_API_KEY),
  };
}

/**
 * Settings DB overrides env when a field is set.
 * Lets staff paste the Turuq key from OMS Settings without a Render redeploy.
 */
export async function loadTuruqCredentials({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedCreds && now - cachedCredsAt < 30_000) {
    return cachedCreds;
  }
  const env = envCredentials();
  let fromDb = { apiKey: '' };
  try {
    const settings = await Settings.findOne({ key: 'global' })
      .select('turuqApiKey')
      .lean();
    fromDb = { apiKey: cleanTuruqSecret(settings?.turuqApiKey) };
  } catch (err) {
    logger.warn({ err: err.message }, 'Turuq credentials: Settings read failed — using env only');
  }
  cachedCreds = { apiKey: fromDb.apiKey || env.apiKey };
  cachedCredsAt = now;
  return cachedCreds;
}

export function turuqCredentials() {
  if (cachedCreds) return cachedCreds;
  return envCredentials();
}

export async function isTuruqConfigured() {
  const { apiKey } = await loadTuruqCredentials();
  return Boolean(apiKey);
}

export function isTuruqConfiguredSync() {
  const { apiKey } = turuqCredentials();
  return Boolean(apiKey);
}

export function resetTuruqCredentialCache() {
  cachedCreds = null;
  cachedCredsAt = 0;
}

function apiBase() {
  return String(config.TURUQ_API_BASE_URL || DEFAULT_BASE).replace(/\/+$/, '');
}

async function assertConfigured() {
  if (!(await isTuruqConfigured())) {
    const err = new Error(
      'Turuq is not configured. Set TURUQ_API_KEY on Render (or paste the key in Settings → Turuq), then retry.'
    );
    err.statusCode = 503;
    throw err;
  }
}

async function parseBody(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function errorMessage(data, status) {
  if (!data || typeof data !== 'object') return `Turuq API error: ${status}`;
  return (
    data.error
    || data.message
    || data.detail
    || (typeof data.raw === 'string' && data.raw.slice(0, 240))
    || `Turuq API error: ${status}`
  );
}

/** Map third-party HTTP codes so they never look like Gazelle JWT failures. */
function mapUpstreamStatus(status) {
  if (status === 401 || status === 403) return 502;
  if (status >= 400 && status < 600) return status;
  return 502;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Live probe used by Settings / health. Does not throw for expected auth failures.
 */
export async function testTuruqConnection() {
  const { apiKey } = await loadTuruqCredentials({ force: true });
  const configured = Boolean(apiKey);
  if (!configured) {
    return {
      ok: false,
      configured: false,
      error: 'Missing Turuq API key. Set TURUQ_API_KEY on Render (or paste it in Settings → Turuq).',
      keyMasked: null,
    };
  }
  try {
    await turuqRequest('/orders', { method: 'GET', query: { limit: 1 }, quiet: true });
    return {
      ok: true,
      configured: true,
      keyMasked: maskSecret(apiKey),
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      keyMasked: maskSecret(apiKey),
      error: err.message,
      statusCode: err.statusCode || null,
    };
  }
}

/**
 * Authenticated call to Turuq Open API.
 * 206 Partial Content is treated as success (OID lookup with some missing OIDs).
 */
export async function turuqRequest(path, { method = 'GET', body, query, quiet = false } = {}) {
  await assertConfigured();
  const { apiKey } = await loadTuruqCredentials();

  let url = `${apiBase()}${path.startsWith('/') ? path : `/${path}`}`;
  if (query && typeof query === 'object') {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value == null || value === '') continue;
      params.set(key, String(value));
    }
    const qs = params.toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  }

  const run = async () => {
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: body != null ? JSON.stringify(body) : undefined,
    });
    const data = await parseBody(response);
    return { response, data };
  };

  let { response, data } = await run();
  if (response.status === 429) {
    const waitSec = Number(response.headers.get('Retry-After')) || 30;
    await sleep(Math.min(Math.max(waitSec, 1), 60) * 1000);
    ({ response, data } = await run());
  }

  const ok = response.ok || response.status === 206;
  if (!ok) {
    if (!quiet) {
      logger.error({ status: response.status, data, path }, 'Turuq API error');
    }
    const raw = errorMessage(data, response.status);
    const err = new Error(
      response.status === 401 || response.status === 403
        ? `Turuq API rejected the request (${raw}). Check TURUQ_API_KEY on Render or Settings → Turuq.`
        : raw
    );
    err.statusCode = mapUpstreamStatus(response.status);
    err.upstreamStatus = response.status;
    err.payload = data;
    throw err;
  }

  return data;
}

export default {
  turuqRequest,
  isTuruqConfigured,
  isTuruqConfiguredSync,
  resetTuruqCredentialCache,
  testTuruqConnection,
  cleanTuruqSecret,
  turuqCredentials,
  loadTuruqCredentials,
};
