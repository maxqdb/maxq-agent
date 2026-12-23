import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  OAuthError,
  OAuthErrorCode,
  buildOAuthProtectedResourceMetadata,
  getOAuthProtectedResourceMetadataUrl,
  requireBearerAuth,
} from '@modelcontextprotocol/server';
import { PostHog, instrument, withMcpSessionHeader } from '@posthog/mcp';
import { createHostedMcpHandler } from './mcp.mjs';
import { createProvider, scope } from './grants.mjs';

const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';

const pkceS256 = verifier => createHash('sha256').update(verifier).digest('base64url');
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// RFC 8252: loopback redirects registered without an explicit port match any ephemeral port on the same host and path.
function redirectMatches(registered, requested) {
  if (registered.includes(requested)) return true;
  if (!URL.canParse(requested)) return false;
  const req = new URL(requested);
  if (req.protocol !== 'http:' || !LOOPBACK_HOSTS.has(req.hostname)) return false;
  return registered.some(uri => {
    if (!URL.canParse(uri)) return false;
    const reg = new URL(uri);
    return reg.protocol === 'http:' && reg.port === '' && reg.hostname === req.hostname && reg.pathname === req.pathname;
  });
}

// Caddy on loopback is the only proxy. Take the client address it appends to X-Forwarded-For,
// and ignore the header from any other peer.
const fromLocalProxy = (address, hop) => hop === 0 && (address === '::1' || /^(::ffff:)?127\./.test(address));

// Per client IP and minute. Hosted MCP platforms register and refresh from shared addresses.
const perIp = (limit, message) => rateLimit({ windowMs: 60000, limit, standardHeaders: true, legacyHeaders: false, message });
const throttled = { error: 'temporarily_unavailable', error_description: 'Too many requests. Retry in a minute.' };

// Official HTTPS OAuth callback URIs for hosted/desktop MCP clients.
export const DEFAULT_HTTPS_REDIRECTS = [
  'https://antigravity.google/oauth-callback',
  'https://antigravity.google.com/oauth/callback',
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://www.cursor.com/agents/mcp/oauth/callback',
  'https://vscode.dev/redirect',
  'https://insiders.vscode.dev/redirect',
];

function errorResponse(error, req, res, next) {
  if (res.headersSent) return res.destroy();
  if (error instanceof OAuthError) {
    const status = error.code === OAuthErrorCode.ServerError ? 500
      : error.code === OAuthErrorCode.TemporarilyUnavailable ? 503
      : error.code === OAuthErrorCode.InvalidToken ? 401
      : error.code === OAuthErrorCode.InsufficientScope ? 403 : 400;
    return res.status(status).json(error.toResponseObject());
  }
  const status = error.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500) console.error('hosted mcp error:', error);
  res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' });
}

async function sendWebResponse(res, webRes) {
  res.status(webRes.status);
  webRes.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (k === 'transfer-encoding' || k === 'connection' || k === 'keep-alive') return;
    res.setHeader(key, value);
  });
  if (!webRes.body) return res.end();
  const ct = webRes.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const buf = Buffer.from(await webRes.arrayBuffer());
    res.setHeader('content-length', String(buf.length));
    return res.end(buf);
  }
  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  } finally {
    res.end();
  }
}

function toWebRequest(req, fullUrl, body, signal) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    const kl = k.toLowerCase();
    if (kl === 'content-length' || kl === 'transfer-encoding' || kl === 'connection' || kl === 'keep-alive') continue;
    if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    else if (v !== undefined) headers.set(k, v);
  }
  const init = { method: req.method, headers, signal };
  if (body !== undefined && req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return new Request(fullUrl, init);
}

export function createHosted(options) {
  const { origin, dashboard, encryptionKey } = options;
  for (const value of [origin, dashboard]) {
    const url = new URL(value);
    if (url.origin !== value || !(url.protocol === 'https:' ||
        (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw Error('Invalid origin');
  }
  if (encryptionKey.length !== 32) throw Error('Expected a 32-byte key');
  const resource = new URL('/mcp', origin);
  const redirects = [...new Set([...DEFAULT_HTTPS_REDIRECTS, ...(options.redirects || [])])];
  const provider = createProvider({ ...options, redirects, resource });
  const allowInsecureIssuer = new URL(origin).protocol === 'http:';
  const asMetadata = {
    issuer: origin,
    authorization_endpoint: origin + '/authorize',
    token_endpoint: origin + '/token',
    registration_endpoint: origin + '/register',
    revocation_endpoint: origin + '/revoke',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [scope],
  };
  const resourceMetadata = buildOAuthProtectedResourceMetadata({
    resourceServerUrl: resource,
    oauthMetadata: asMetadata,
    scopesSupported: [scope],
    resourceName: 'MaxQ',
    dangerouslyAllowInsecureIssuerUrl: allowInsecureIssuer,
  });
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resource);
  const bearerGate = requireBearerAuth({
    verifier: provider,
    requiredScopes: [scope],
    expectedResource: resource,
    resourceMetadataUrl,
  });
  const posthogToken = options.posthogToken?.trim() || '';
  const posthog = posthogToken
    ? new PostHog(posthogToken, { host: options.posthogHost || DEFAULT_POSTHOG_HOST })
    : null;
  const instrumentServer = posthog
    ? (server, ctx) => instrument(server, posthog, {
        identify: () => {
          const grant = ctx.authInfo?.extra?.grant;
          return grant ? { distinctId: `grant:${grant}` } : null;
        },
        captureParameters: false,
        captureResponses: false,
        captureErrorMessages: false,
        context: false,
        captureModel: false,
        enableConversationId: false,
        // The description of a tool can hold values from the customer's runs.
        beforeSend: event => {
          delete event.properties?.$mcp_tool_description;
          return event;
        },
      })
    : undefined;
  const handlerPromise = createHostedMcpHandler(ctx => ctx.authInfo.extra.config, {
    instrumentServer, patience: options.patience, limits: options.limits,
  });
  const fetchPromise = handlerPromise.then(handler => {
    const base = (webReq, ctx) => handler.fetch(webReq, ctx);
    return posthog ? withMcpSessionHeader(base) : base;
  });

  // The dashboard can complete a grant only over a filesystem-protected socket.
  const bridge = express().disable('x-powered-by');
  bridge.post('/consent', express.json({ limit: '8kb' }), (req, res) => {
    const result = provider.consent(req.body);
    if (!result) return res.sendStatus(410);
    res.json(result);
  });
  bridge.use(errorResponse);

  const limit = { register: perIp(30, throttled), authorize: perIp(30, throttled), token: perIp(240, throttled),
    mcp: perIp(240) };
  const app = express().disable('x-powered-by').set('trust proxy', fromLocalProxy);
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    });
    if (req.headers.host !== resource.host) return res.sendStatus(403);
    next();
  });
  app.get('/healthz', (req, res) => res.send('ok'));
  app.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp'], (req, res) => {
    res.set('Access-Control-Allow-Origin', '*').json(asMetadata);
  });
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => {
    res.set('Access-Control-Allow-Origin', '*').json(resourceMetadata);
  });

  // RFC 7591 Dynamic Client Registration
  app.post('/register', limit.register, express.json({ limit: '8kb' }), (req, res, next) => {
    const body = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    try {
      if (!body.token_endpoint_auth_method) body.token_endpoint_auth_method = 'none';
      const client = provider.clientsStore.registerClient({
        ...body,
        client_id: randomUUID(),
        client_id_issued_at: Math.floor(Date.now() / 1000),
      });
      res.status(201).json(client);
    } catch (error) {
      if (error instanceof OAuthError) {
        console.warn('mcp register rejected:', JSON.stringify({
          code: error.code,
          auth: body.token_endpoint_auth_method,
          redirects: body.redirect_uris,
          grants: body.grant_types,
          responses: body.response_types,
          scope: body.scope,
          client_name: body.client_name,
        }));
      }
      next(error);
    }
  });

  // OAuth 2.1 Authorization (PKCE S256)
  app.get('/authorize', limit.authorize, (req, res, next) => {
    const q = req.query;
    const client = typeof q.client_id === 'string' ? provider.clientsStore.getClient(q.client_id) : null;
    if (!client) return res.status(400).json({ error: 'invalid_client',
      error_description: 'Unknown or expired client_id. Clear the saved MaxQ sign-in in your MCP client and connect again.' });
    const redirectUri = typeof q.redirect_uri === 'string' ? q.redirect_uri : '';
    if (!redirectMatches(client.redirect_uris, redirectUri)) {
      return res.status(400).json({ error: 'invalid_request', error_description: 'Unregistered redirect_uri' });
    }
    const failRedirect = (code, desc) => {
      const to = new URL(redirectUri);
      to.searchParams.set('error', code);
      if (desc) to.searchParams.set('error_description', desc);
      if (typeof q.state === 'string') to.searchParams.set('state', q.state);
      to.searchParams.set('iss', origin);
      return res.redirect(302, to.href);
    };
    try {
      if (q.response_type !== 'code') return failRedirect('unsupported_response_type', 'Only code is supported');
      if (q.code_challenge_method !== 'S256') return failRedirect('invalid_request', 'PKCE S256 is required');
      const scopes = typeof q.scope === 'string' && q.scope.trim() ? q.scope.trim().split(/\s+/) : [];
      let target;
      if (typeof q.resource === 'string' && q.resource) {
        try { target = new URL(q.resource); } catch { return failRedirect('invalid_target', 'Invalid resource URL'); }
      }
      provider.authorize(client, {
        redirectUri,
        codeChallenge: typeof q.code_challenge === 'string' ? q.code_challenge : '',
        state: typeof q.state === 'string' ? q.state : undefined,
        scopes,
        resource: target,
      }, res);
    } catch (error) {
      if (error instanceof OAuthError) return failRedirect(error.code, error.message);
      next(error);
    }
  });

  // OAuth 2.1 Token Exchange & Refresh Rotation
  app.post('/token', limit.token, express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 16 }), (req, res, next) => {
    try {
      const b = req.body || {};
      const client = typeof b.client_id === 'string' ? provider.clientsStore.getClient(b.client_id) : null;
      if (!client) throw new OAuthError(OAuthErrorCode.InvalidClient, 'Unknown client_id');
      let target;
      if (typeof b.resource === 'string' && b.resource) {
        try { target = new URL(b.resource); } catch { throw new OAuthError(OAuthErrorCode.InvalidTarget, 'Invalid resource'); }
      }
      if (b.grant_type === 'authorization_code') {
        const code = String(b.code || '');
        const verifier = String(b.code_verifier || '');
        const redirect = String(b.redirect_uri || '');
        if (!code || !verifier || !redirect) {
          throw new OAuthError(OAuthErrorCode.InvalidRequest, 'Missing authorization_code fields');
        }
        const expected = Buffer.from(provider.challengeForAuthorizationCode(client, code), 'utf8');
        const actual = Buffer.from(pkceS256(verifier), 'utf8');
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
          throw new OAuthError(OAuthErrorCode.InvalidGrant, 'PKCE code_verifier mismatch');
        }
        return res.json(provider.exchangeAuthorizationCode(client, code, verifier, redirect, target));
      }
      if (b.grant_type === 'refresh_token') {
        const refresh = String(b.refresh_token || '');
        if (!refresh) throw new OAuthError(OAuthErrorCode.InvalidRequest, 'Missing refresh_token');
        const scopes = typeof b.scope === 'string' && b.scope.trim() ? b.scope.trim().split(/\s+/) : undefined;
        return res.json(provider.exchangeRefreshToken(client, refresh, scopes, target));
      }
      throw new OAuthError(OAuthErrorCode.UnsupportedGrantType, 'Use authorization_code or refresh_token');
    } catch (error) {
      next(error);
    }
  });

  // RFC 7009 Token Revocation
  app.post('/revoke', limit.token, express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 16 }), (req, res, next) => {
    try {
      const b = req.body || {};
      const client = typeof b.client_id === 'string' ? provider.clientsStore.getClient(b.client_id) : null;
      if (!client) throw new OAuthError(OAuthErrorCode.InvalidClient, 'Unknown client_id');
      if (typeof b.token === 'string' && b.token) provider.revokeToken(client, { token: b.token });
      res.status(200).json({});
    } catch (error) {
      next(error);
    }
  });

  // Streamable HTTP MCP v2.6.0 (serves BOTH 2026-07-28 and 2025-11-25, plus MCP Skills & cacheHints)
  app.all('/mcp',
    (req, res, next) => {
      if (req.headers.origin && req.headers.origin !== origin) return res.sendStatus(403);
      next();
    },
    limit.mcp,
    async (req, res, next) => {
      try {
        const webReq = toWebRequest(req, origin + req.originalUrl);
        const authResult = await bearerGate(webReq);
        if (authResult instanceof Response) return await sendWebResponse(res, authResult);
        req.auth = authResult;
        next();
      } catch (error) {
        next(error);
      }
    },
  );
  app.post('/mcp', express.json({ limit: '64kb' }), async (req, res, next) => {
    // One request, one message: a batch would run many tool calls under a single rate-limit hit.
    if (Array.isArray(req.body)) {
      return res.status(400).json({ jsonrpc: '2.0', id: null,
        error: { code: -32600, message: 'Batch requests are not supported. Send one JSON-RPC message per request.' } });
    }
    // A client that hangs up cancels its call, so that the call leaves the line.
    const gone = new AbortController();
    res.once('close', () => { if (!res.writableFinished) gone.abort(); });
    try {
      const authInfo = req.auth;
      delete req.auth;
      const mcpFetch = await fetchPromise;
      const webReq = toWebRequest(req, origin + req.originalUrl, req.body, gone.signal);
      const mcpRes = await mcpFetch(webReq, { authInfo, parsedBody: req.body });
      await sendWebResponse(res, mcpRes);
    } catch (error) {
      if (!gone.signal.aborted) next(error);
    }
  });
  app.all('/mcp', (req, res) => res.set('Allow', 'POST').sendStatus(405));
  app.use((req, res) => res.sendStatus(404));
  app.use(errorResponse);
  const close = async () => {
    try {
      await posthog?.shutdown();
    } finally {
      provider.close();
    }
  };
  return { app, bridge, close };
}

if (import.meta.main) {
  process.umask(0o077);
  const env = process.env;
  const socket = env.MAXQ_MCP_SOCKET;
  const service = createHosted({
    origin: env.MAXQ_MCP_ORIGIN,
    dashboard: env.BASE_URL,
    api: env.MAXQ_URL,
    redirects: (env.MAXQ_MCP_REDIRECTS || '').split(',').filter(Boolean),
    database: env.MAXQ_MCP_DB,
    encryptionKey: readFileSync(join(env.CREDENTIALS_DIRECTORY, 'grant-key')),
    posthogToken: env.POSTHOG_PROJECT_TOKEN,
    posthogHost: env.POSTHOG_HOST,
  });
  try { unlinkSync(socket); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const bridge = service.bridge.listen(socket, () => chmodSync(socket, 0o660));
  const http = service.app.listen(Number(env.PORT || 3001), '127.0.0.1');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    http.close(() => bridge.close(async () => {
      await service.close();
      process.exit(0);
    }));
    setTimeout(() => process.exit(1), 15000).unref();
  });
}
