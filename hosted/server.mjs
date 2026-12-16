import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { chmodSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { createMcpServer } from '../mcp/server.mjs';
import { createProvider, scope } from './grants.mjs';

function errorResponse(error, req, res, next) {
  if (res.headersSent) return res.destroy();
  const status = error.status >= 400 && error.status < 500 ? error.status : 500;
  res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' });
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
  const provider = createProvider({ ...options, resource });
  const oauth = { provider, issuerUrl: new URL(origin), resourceServerUrl: resource,
    scopesSupported: [scope], resourceName: 'MaxQ' };

  // The dashboard can complete a grant only over a filesystem-protected socket.
  const bridge = express().disable('x-powered-by');
  bridge.post('/consent', express.json({ limit: '8kb' }), (req, res) => {
    const result = provider.consent(req.body);
    if (!result) return res.sendStatus(410);
    res.json(result);
  });
  bridge.use(errorResponse);

  const app = express().disable('x-powered-by').set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" });
    if (req.headers.host !== resource.host) return res.sendStatus(403);
    next();
  });
  app.get('/healthz', (req, res) => res.send('ok'));
  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    res.set('Access-Control-Allow-Origin', '*').json({ ...createOAuthMetadata(oauth),
      token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'] });
  });
  app.post('/register', express.json({ limit: '8kb' }), (req, res, next) => {
    if (req.body && typeof req.body === 'object') req.body.token_endpoint_auth_method ??= 'none';
    next();
  });
  app.use(['/authorize', '/token', '/revoke'], express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 16 }));
  app.use(mcpAuthRouter(oauth));
  app.all('/mcp', (req, res, next) => {
    if (req.headers.origin && req.headers.origin !== origin) return res.sendStatus(403);
    next();
  }, rateLimit({ windowMs: 60000, limit: 240, standardHeaders: true, legacyHeaders: false }),
  requireBearerAuth({ verifier: provider, requiredScopes: [scope], expectedResource: resource,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource) }));
  app.post('/mcp', express.json({ limit: '64kb' }), async (req, res) => {
    const server = createMcpServer(req.auth.config, undefined, { hosted: true });
    delete req.auth;
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (req, res) => res.set('Allow', 'POST').sendStatus(405));
  app.use((req, res) => res.sendStatus(404));
  app.use(errorResponse);
  return { app, bridge, close: provider.close };
}

if (import.meta.main) {
  process.umask(0o077);
  const env = process.env;
  const socket = env.MAXQ_MCP_SOCKET;
  const service = createHosted({
    origin: env.MAXQ_MCP_ORIGIN, dashboard: env.BASE_URL, api: env.MAXQ_URL,
    redirects: (env.MAXQ_MCP_REDIRECTS || '').split(',').filter(Boolean),
    database: env.MAXQ_MCP_DB,
    encryptionKey: readFileSync(join(env.CREDENTIALS_DIRECTORY, 'grant-key')),
  });
  try { unlinkSync(socket); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const bridge = service.bridge.listen(socket, () => chmodSync(socket, 0o660));
  const http = service.app.listen(Number(env.PORT || 3001), '127.0.0.1');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    http.close(() => bridge.close(service.close));
    setTimeout(() => process.exit(1), 15000).unref();
  });
}
