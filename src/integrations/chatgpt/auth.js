import crypto from 'node:crypto';
import express, { Router } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { config } from '../../config/index.js';
import User from '../../models/User.js';
import Grant from '../../models/ChatGptGrant.js';
import { loginAccountLimiter, loginIpLimiter } from '../../middleware/loginRateLimit.js';

const SCOPE = 'gazelle:read';
const ACCESS_SECONDS = 3600;
const REFRESH_SECONDS = 30 * 24 * 3600;

const hash = (value) => crypto.createHash('sha256').update(String(value)).digest('base64url');
const random = () => crypto.randomBytes(32).toString('base64url');
const signingKey = () => crypto.createHmac('sha256', config.JWT_SECRET).update('gazelle-chatgpt-readonly-v1').digest();

function sign(payload, type, expiresIn) {
  return jwt.sign({ ...payload, typ: type }, signingKey(), {
    algorithm: 'HS256',
    audience: 'gazelle-chatgpt',
    ...(expiresIn ? { expiresIn } : {}),
  });
}

function verify(token, type) {
  try {
    const data = jwt.verify(token, signingKey(), { algorithms: ['HS256'], audience: 'gazelle-chatgpt' });
    return data.typ === type ? data : null;
  } catch {
    return null;
  }
}

function equal(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

export function publicBaseUrl(req) {
  if (config.NODE_ENV === 'production') {
    const configured = process.env.RENDER_EXTERNAL_URL || config.APP_URL;
    return String(configured).replace(/\/+$/, '');
  }
  return `${req.protocol}://${req.get('host')}`;
}

function allowedRedirect(value) {
  if (typeof value !== 'string' || value.length > 500) return false;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.hostname !== 'chatgpt.com' || u.port || u.username || u.password || u.hash || u.search) {
      return false;
    }
    return (
      u.pathname === '/connector_platform_oauth_redirect'
      || /^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(u.pathname)
      || /^\/aip\/[A-Za-z0-9_-]+\/oauth\/callback$/.test(u.pathname)
    );
  } catch {
    return false;
  }
}

async function activeAdmin(id) {
  if (!id) return null;
  const user = await User.findById(id).select('role isActive').lean();
  return user?.isActive && user.role === 'admin' ? user : null;
}

export async function authenticateRead(req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    const header = req.get('Authorization') || '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    const token = match?.[1];
    const apiKey = String(process.env.GAZELLE_READ_API_KEY || '').trim();
    if (token && apiKey.length >= 32 && equal(token, apiKey)) {
      req.readAccess = { type: 'api_key' };
      return next();
    }
    const data = token ? verify(token, 'access') : null;
    const base = publicBaseUrl(req);
    if (
      data
      && data.iss === base
      && data.resource === `${base}/mcp`
      && data.scope === SCOPE
      && await activeAdmin(data.sub)
    ) {
      req.readAccess = { type: 'oauth', userId: data.sub };
      return next();
    }
    res.set('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`);
    return res.status(401).json({ error: 'Authentication required' });
  } catch (err) {
    return next(err);
  }
}

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function cookie(req, name) {
  for (const part of String(req.get('Cookie') || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return '';
}

function loginPage(res, request, csrf, error = '', status = 200) {
  res.set({
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'; base-uri 'none'",
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.status(status).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ChatGPT to Gazelle</title>
<style>body{font-family:system-ui,sans-serif;background:#f5f5f4;margin:0;padding:24px}main{max-width:400px;margin:6vh auto;background:white;padding:28px;border-radius:12px}label{display:block;margin:16px 0 6px}input{box-sizing:border-box;width:100%;padding:10px}button{margin-top:18px;padding:10px 14px;cursor:pointer}.error{color:#b91c1c}</style>
</head><body><main>
<h1>Connect ChatGPT to Gazelle</h1>
<p>Sign in with a Gazelle admin account to allow ChatGPT to read orders, returns, and inventory. ChatGPT cannot change data through this connection.</p>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/chatgpt/authorize">
<input type="hidden" name="request" value="${esc(request)}">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit" name="decision" value="allow">Allow read-only access</button>
<button type="submit" name="decision" value="deny" formnovalidate>Cancel</button>
</form></main></body></html>`);
}

function redirect(res, uri, params, base) {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, value);
  }
  url.searchParams.set('iss', base);
  return res.redirect(302, url.toString());
}

async function saveGrant(kind, fields, seconds) {
  const token = random();
  await Grant.create({
    ...fields,
    kind,
    hash: hash(token),
    expiresAt: new Date(Date.now() + seconds * 1000),
  });
  return token;
}

async function issueTokens(grant, base) {
  const refresh = await saveGrant('refresh', {
    family: grant.family,
    userId: grant.userId,
    clientId: grant.clientId,
  }, REFRESH_SECONDS);
  const access = sign({
    sub: String(grant.userId),
    iss: base,
    resource: `${base}/mcp`,
    scope: SCOPE,
  }, 'access', ACCESS_SECONDS);
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_SECONDS,
    refresh_token: refresh,
    scope: SCOPE,
  };
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function createChatGptOAuthRouter() {
  const router = Router();

  const protectedMetadata = (req, res) => {
    const base = publicBaseUrl(req);
    res.json({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'Gazelle read-only',
    });
  };
  router.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], protectedMetadata);

  router.get('/.well-known/oauth-authorization-server', (req, res) => {
    const base = publicBaseUrl(req);
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/chatgpt/authorize`,
      token_endpoint: `${base}/oauth/chatgpt/token`,
      registration_endpoint: `${base}/oauth/chatgpt/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    });
  });

  const registrationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  });

  router.post('/oauth/chatgpt/register', registrationLimiter, (req, res) => {
    const body = req.body || {};
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(allowedRedirect)) {
      return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'Only ChatGPT callback URLs are allowed' });
    }
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') {
      return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'Use token_endpoint_auth_method none' });
    }
    const clientId = sign({ redirect_uris: uris }, 'client');
    res.set('Cache-Control', 'no-store');
    return res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: 'ChatGPT',
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    });
  });

  router.get('/oauth/chatgpt/authorize', (req, res) => {
    const q = req.query;
    const base = publicBaseUrl(req);
    const client = typeof q.client_id === 'string' ? verify(q.client_id, 'client') : null;
    if (!client || !allowedRedirect(q.redirect_uri) || !client.redirect_uris.includes(q.redirect_uri)) {
      return res.status(400).json({ error: 'invalid_request', error_description: 'Invalid client or redirect URI' });
    }
    const state = typeof q.state === 'string' ? q.state : '';
    const fail = (error, description) => redirect(res, q.redirect_uri, { error, error_description: description, state }, base);
    if (q.response_type !== 'code') return fail('unsupported_response_type', 'Only code is supported');
    if (
      q.code_challenge_method !== 'S256'
      || typeof q.code_challenge !== 'string'
      || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)
    ) {
      return fail('invalid_request', 'PKCE S256 is required');
    }
    if (q.resource !== undefined && q.resource !== `${base}/mcp`) {
      return fail('invalid_target', 'Invalid resource');
    }
    if (q.scope !== undefined) {
      if (typeof q.scope !== 'string' || q.scope.split(/\s+/).filter(Boolean).some((s) => ![SCOPE, 'offline_access'].includes(s))) {
        return fail('invalid_scope', 'Only read-only access is supported');
      }
    }
    if (state.length > 2000) return res.status(400).json({ error: 'invalid_request' });

    const csrf = random();
    const request = sign({
      clientId: q.client_id,
      redirectUri: q.redirect_uri,
      challenge: q.code_challenge,
      state,
      csrf: hash(csrf),
    }, 'request', 600);
    res.cookie('gazelle_chatgpt_csrf', csrf, {
      httpOnly: true,
      secure: base.startsWith('https://'),
      sameSite: 'lax',
      path: '/oauth/chatgpt',
      maxAge: 600 * 1000,
    });
    return loginPage(res, request, csrf);
  });

  router.post(
    '/oauth/chatgpt/authorize',
    express.urlencoded({ extended: false, limit: '16kb' }),
    loginIpLimiter,
    loginAccountLimiter,
    wrap(async (req, res) => {
      const body = req.body || {};
      const request = typeof body.request === 'string' ? verify(body.request, 'request') : null;
      const csrf = cookie(req, 'gazelle_chatgpt_csrf');
      if (!request || !csrf || typeof body.csrf !== 'string' || !equal(csrf, body.csrf) || !equal(hash(csrf), request.csrf)) {
        return res.status(400).json({ error: 'invalid_request', error_description: 'Login expired. Start the connection again from ChatGPT.' });
      }
      const base = publicBaseUrl(req);
      if (body.decision === 'deny') {
        return redirect(res, request.redirectUri, { error: 'access_denied', state: request.state }, base);
      }
      if (body.decision !== 'allow' || typeof body.email !== 'string' || typeof body.password !== 'string') {
        return loginPage(res, body.request, csrf, 'Enter your email and password.', 400);
      }
      const user = await User.findOne({ email: body.email.trim().toLowerCase(), isActive: true });
      const valid = user ? await bcrypt.compare(body.password, user.passwordHash) : false;
      if (!valid || user.role !== 'admin') {
        return loginPage(res, body.request, csrf, 'Invalid credentials or this account is not an admin.', 401);
      }
      const code = await saveGrant('code', {
        family: random(),
        userId: user._id,
        clientId: request.clientId,
        redirectUri: request.redirectUri,
        codeChallenge: request.challenge,
      }, 300);
      res.clearCookie('gazelle_chatgpt_csrf', { path: '/oauth/chatgpt' });
      return redirect(res, request.redirectUri, { code, state: request.state }, base);
    })
  );

  router.post('/oauth/chatgpt/token', express.urlencoded({ extended: false, limit: '16kb' }), wrap(async (req, res) => {
    const body = req.body || {};
    const base = publicBaseUrl(req);
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    const fail = (error = 'invalid_grant') => res.status(400).json({ error });
    if (body.resource !== undefined && body.resource !== `${base}/mcp`) return fail('invalid_target');
    if (typeof body.client_id !== 'string' || !verify(body.client_id, 'client')) return fail('invalid_client');

    if (body.grant_type === 'authorization_code') {
      if (
        typeof body.code !== 'string'
        || typeof body.code_verifier !== 'string'
        || !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier)
      ) return fail();
      const grant = await Grant.findOne({ hash: hash(body.code), kind: 'code' }).lean();
      if (
        !grant
        || grant.clientId !== body.client_id
        || grant.redirectUri !== body.redirect_uri
        || grant.expiresAt <= new Date()
        || !equal(hash(body.code_verifier), grant.codeChallenge)
      ) return fail();
      const consumed = await Grant.findOneAndUpdate(
        { _id: grant._id, used: false, expiresAt: { $gt: new Date() } },
        { $set: { used: true } },
        { new: true }
      ).lean();
      if (!consumed) {
        await Grant.deleteMany({ family: grant.family });
        return fail();
      }
      if (!await activeAdmin(grant.userId)) return fail();
      return res.json(await issueTokens(grant, base));
    }

    if (body.grant_type === 'refresh_token') {
      if (typeof body.refresh_token !== 'string') return fail();
      if (body.scope !== undefined && body.scope !== SCOPE) return fail('invalid_scope');
      const grant = await Grant.findOne({ hash: hash(body.refresh_token), kind: 'refresh' }).lean();
      if (!grant || grant.clientId !== body.client_id || grant.expiresAt <= new Date()) return fail();
      const consumed = await Grant.findOneAndUpdate(
        { _id: grant._id, used: false, expiresAt: { $gt: new Date() } },
        { $set: { used: true } },
        { new: true }
      ).lean();
      if (!consumed) {
        await Grant.deleteMany({ family: grant.family });
        return fail();
      }
      if (!await activeAdmin(grant.userId)) return fail();
      return res.json(await issueTokens(grant, base));
    }
    return fail('unsupported_grant_type');
  }));

  return router;
}
