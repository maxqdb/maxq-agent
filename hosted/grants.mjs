import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { settings, targetSettings } from '../shared/operations.mjs';

// Local profiles always require a fixed read namespace.
const accountSettings = z.strictObject({
  url: targetSettings.shape.url, key: settings.shape.key, mode: z.literal('account'),
});

const InvalidClientMetadataError = msg => new OAuthError(OAuthErrorCode.InvalidClientMetadata, msg);
const InvalidGrantError = msg => new OAuthError(OAuthErrorCode.InvalidGrant, msg);
const InvalidRequestError = msg => new OAuthError(OAuthErrorCode.InvalidRequest, msg);
const InvalidScopeError = msg => new OAuthError(OAuthErrorCode.InvalidScope, msg);
const InvalidTargetError = msg => new OAuthError(OAuthErrorCode.InvalidTarget, msg);
const InvalidTokenError = msg => new OAuthError(OAuthErrorCode.InvalidToken, msg);
const TemporarilyUnavailableError = msg => new OAuthError(OAuthErrorCode.TemporarilyUnavailable, msg);

export const scope = 'trajectories:read';
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const idleLimit = 30 * 86400;
const grantLimit = 90 * 86400;
const pendingLifetime = 600;
// A client that never completes consent expires soon. Consent extends it past every grant it holds.
const registrationLifetime = 3600;
const clientLifetime = grantLimit + pendingLifetime;
const accessLifetime = 15 * 60;
const maxClients = 10000;
const maxPending = 4096;
const maxPendingPerClient = 16;

function redirectAllowed(value, allowed) {
  if (typeof value !== 'string' || !URL.canParse(value) || value.length > 512 || /[\\#\s]/.test(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || url.search) return false;
  const canonical = url.pathname === '/' && !value.endsWith('/') ? url.href.slice(0, -1) : url.href;
  if (canonical !== value) return false;
  if (url.protocol === 'https:') return allowed.includes(value);
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function checkScope(scopes) {
  if (scopes?.length && (scopes.length !== 1 || scopes[0] !== scope)) throw InvalidScopeError('Read access only');
}

// One local issuer per store. Raw OAuth credentials never enter SQLite.
export function createProvider({ database, encryptionKey, resource, dashboard, api, redirects = [], clock = now }) {
  const db = new DatabaseSync(database);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    PRAGMA busy_timeout=2000;
    CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, metadata TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, client TEXT REFERENCES clients ON DELETE CASCADE,
      redirect TEXT, challenge TEXT, state TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, client TEXT REFERENCES clients ON DELETE CASCADE,
      owner TEXT, namespace TEXT, audience TEXT, sealed BLOB, expires INTEGER, deadline INTEGER, code TEXT UNIQUE,
      redirect TEXT, challenge TEXT, access TEXT UNIQUE, access_exp INTEGER, refresh TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS spent (digest TEXT PRIMARY KEY, grant_id TEXT REFERENCES grants ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS spent_grant ON spent(grant_id);
    CREATE INDEX IF NOT EXISTS pending_client ON pending(client);
    CREATE INDEX IF NOT EXISTS grants_client ON grants(client);
  `);
  const get = (q, ...values) => db.prepare(q).get(...values);
  const run = (q, ...values) => db.prepare(q).run(...values);
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const count = (table, where = '1', ...values) => get('SELECT COUNT(*) n FROM ' + table + ' WHERE ' + where, ...values).n;
  function clean() {
    const t = clock();
    for (const table of ['pending', 'grants']) run('DELETE FROM ' + table + ' WHERE expires <= ?', t);
    // A client with a live request keeps it until consent, which extends the client, or until the request expires.
    run(`DELETE FROM clients WHERE expires <= ? AND NOT EXISTS (SELECT 1 FROM pending WHERE client=clients.id)
         AND NOT EXISTS (SELECT 1 FROM grants WHERE client=clients.id)`, t);
  }
  // Make room by dropping the oldest client without a grant, preferring one with no request in progress.
  function evictClient() {
    for (const busy of ['NOT EXISTS', 'EXISTS']) {
      const victim = get(`SELECT id FROM clients WHERE NOT EXISTS (SELECT 1 FROM grants WHERE client=clients.id)
        AND ${busy} (SELECT 1 FROM pending WHERE client=clients.id) ORDER BY rowid LIMIT 1`);
      if (victim) return run('DELETE FROM clients WHERE id=?', victim.id);
    }
    throw TemporarilyUnavailableError('Registration full');
  }
  clean();
  const timer = setInterval(clean, 60000).unref();
  const clientsStore = {
    registerClient(c) {
      const authMethod = c.token_endpoint_auth_method || 'none';
      if (!['none', 'client_secret_post', 'client_secret_basic'].includes(authMethod) ||
          !Array.isArray(c.redirect_uris) || !c.redirect_uris.length || c.redirect_uris.length > 8 ||
          !c.redirect_uris.every(v => redirectAllowed(v, redirects)) ||
          (c.grant_types !== undefined && (!Array.isArray(c.grant_types) ||
            c.grant_types.some(t => !['authorization_code','refresh_token'].includes(t)))) ||
          (c.response_types !== undefined && (!Array.isArray(c.response_types) ||
            c.response_types.some(t => t !== 'code'))))
        throw InvalidClientMetadataError('Use a public client and a loopback or approved HTTPS callback');
      const requestedScopes = typeof c.scope === 'string' && c.scope.trim() ? c.scope.trim().split(/\s+/) : undefined;
      checkScope(requestedScopes);
      const client = {
        client_id: c.client_id, client_id_issued_at: c.client_id_issued_at,
        redirect_uris: c.redirect_uris, token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code','refresh_token'], response_types: ['code'], scope,
      };
      transaction(() => {
        if (count('clients') >= maxClients) clean();
        if (count('clients') >= maxClients) evictClient();
        run('INSERT INTO clients VALUES(?,?,?)', client.client_id, JSON.stringify(client), clock() + registrationLifetime);
      });
      return client;
    },
    getClient(id) {
      const row = get('SELECT metadata FROM clients WHERE id=? AND expires>?', id, clock());
      if (row) return JSON.parse(row.metadata);
    },
  };

  function authorize(client, params, res) {
    checkScope(params.scopes);
    if (params.resource && params.resource.href !== resource.href) throw InvalidTargetError('Specify the MCP resource');
    if (!redirectAllowed(params.redirectUri, redirects) || !/^[\w-]{43}$/.test(params.codeChallenge) ||
        params.state?.length > 1024) throw InvalidRequestError('Invalid authorization parameters');
    const handle = random();
    // A new request replaces the oldest one past either cap, so a flood cannot lock out real users.
    const oldest = (where, n, ...values) => run(`DELETE FROM pending WHERE id IN
      (SELECT id FROM pending WHERE ${where} ORDER BY rowid LIMIT ?)`, ...values, n);
    transaction(() => {
      const mine = count('pending', 'client=?', client.client_id);
      if (mine >= maxPendingPerClient) oldest('client=?', mine - maxPendingPerClient + 1, client.client_id);
      if (count('pending') >= maxPending) run('DELETE FROM pending WHERE expires <= ?', clock());
      const all = count('pending');
      if (all >= maxPending) oldest('1', all - maxPending + 1);
      run('INSERT INTO pending VALUES(?,?,?,?,?,?)', hash(handle), client.client_id, params.redirectUri,
        params.codeChallenge, params.state ?? null, clock() + pendingLifetime);
    });
    res.redirect(303, dashboard + '/mcp/consent?request=' + handle);
  }

  // Only reachable via the private dashboard socket. The dashboard owns identity
  // and the approved scope. Never take an API origin or access mode from a client.
  function consent({ request, decision, namespace, account, key, keyId, keyExpires, owner }) {
    if (decision === 'disconnect') {
      run('DELETE FROM grants WHERE id=?', keyId);
      return {};
    }
    if (decision === 'remove') {
      run('DELETE FROM grants WHERE owner=?', hash(owner));
      return {};
    }
    const row = get('SELECT * FROM pending WHERE id=? AND expires>?', hash(request), clock());
    if (!row) return;
    if (decision === 'inspect') return { callback: row.redirect };
    if (!['allow','deny'].includes(decision)) return;
    const url = new URL(row.redirect);
    if (row.state !== null) url.searchParams.set('state', row.state);
    url.searchParams.set('iss', resource.origin);
    transaction(() => {
      run('DELETE FROM pending WHERE id=?', row.id);
      if (decision === 'deny') {
        url.searchParams.set('error','access_denied');
        return;
      }
      // A null scope is accepted only from the explicit account consent flow.
      if ((account === true) !== (namespace === null)) throw invalid();
      const config = namespace === null
        ? accountSettings.parse({ url: api, key, mode: 'account' })
        : settings.parse({ url: api, key, namespace, mode: 'read' });
      const issued = clock();
      if (!Number.isSafeInteger(keyExpires) || keyExpires <= issued) throw invalid();
      const deadline = Math.min(issued + grantLimit, keyExpires);
      const code = random();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
      cipher.setAAD(Buffer.from(JSON.stringify([keyId, namespace, resource.href])));
      const data = Buffer.concat([iv, cipher.update(config.key), cipher.final(), cipher.getAuthTag()]);
      run(`INSERT INTO grants(id,client,owner,namespace,audience,sealed,expires,code,redirect,challenge,deadline)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`, keyId, row.client, hash(owner), namespace, resource.href, data,
           Math.min(issued + 60, deadline), hash(code), row.redirect, row.challenge, deadline);
      run('UPDATE clients SET expires=MAX(expires,?) WHERE id=?', issued + clientLifetime, row.client);
      url.searchParams.set('code',code);
    });
    return { location: url.href };
  }

  const invalid = () => InvalidGrantError('Grant expired or unavailable');
  function grant(client, type, token) {
    const digest = hash(token);
    const row = get('SELECT * FROM grants WHERE ' + type + '=? AND client=? AND audience=? AND expires>?',
      digest, client.client_id, resource.href, clock());
    if (row) return row;
    // A consumed code or refresh token presented again invalidates the family.
    run('DELETE FROM grants WHERE client=? AND id IN (SELECT grant_id FROM spent WHERE digest=?)',
      client.client_id, digest);
    throw invalid();
  }
  function rotate(row) {
    const access = random(), refresh = random();
    const issued = clock();
    const expires = Math.min(row.deadline, issued + idleLimit);
    const ttl = Math.min(accessLifetime, expires - issued);
    if (ttl <= 0) throw invalid();
    transaction(() => {
      run('INSERT INTO spent VALUES(?,?)', row.refresh ?? row.code, row.id);
      run(`UPDATE grants SET code=NULL,redirect=NULL,challenge=NULL,access=?,access_exp=?,refresh=?,expires=?
           WHERE id=?`, hash(access), issued + ttl, hash(refresh), expires, row.id);
    });
    return { access_token: access, token_type: 'Bearer', refresh_token: refresh, expires_in: ttl, scope };
  }
  return {
    clientsStore, authorize, consent,
    close() { clearInterval(timer); db.close(); },
    challengeForAuthorizationCode(client, code) { return grant(client, 'code', code).challenge; },
    exchangeAuthorizationCode(client, code, verifier, redirect, target) {
      const row = grant(client,'code',code);
      if (redirect !== row.redirect || (target && target.href !== resource.href)) throw invalid();
      return rotate(row);
    },
    exchangeRefreshToken(client, token, scopes, target) {
      checkScope(scopes);
      if (target && target.href !== resource.href) throw InvalidTargetError('Unknown resource');
      return rotate(grant(client,'refresh',token));
    },
    revokeToken(client, {token}) {
      run('DELETE FROM grants WHERE client=? AND (access=? OR refresh=?)', client.client_id, hash(token), hash(token));
    },
    verifyAccessToken(token) {
      const row = get('SELECT * FROM grants WHERE access=? AND audience=? AND access_exp>? AND expires>?',
        hash(token), resource.href, clock(), clock());
      if (!row) throw InvalidTokenError('Reconnect to MaxQ');
      const data = Buffer.from(row.sealed);
      const cipher = createDecipheriv('aes-256-gcm', encryptionKey, data.subarray(0,12));
      cipher.setAAD(Buffer.from(JSON.stringify([row.id, row.namespace, row.audience])));
      cipher.setAuthTag(data.subarray(-16));
      const key = Buffer.concat([cipher.update(data.subarray(12,-16)), cipher.final()]).toString();
      const config = row.namespace === null
        ? accountSettings.parse({ url: api, key, mode: 'account' })
        : settings.parse({ url: api, namespace: row.namespace, mode: 'read', key });
      // A successful read near the end of an access token's life counts as activity too.
      const expires = Math.min(row.deadline, clock() + idleLimit);
      if (expires > row.expires) run('UPDATE grants SET expires=? WHERE id=?', expires, row.id);
      return { token, clientId: row.client, scopes: [scope], expiresAt: row.access_exp, resource,
        extra: { config, grant: row.id } };
    },
  };
}
