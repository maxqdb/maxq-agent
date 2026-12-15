import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError,
  InvalidTargetError, InvalidTokenError, TemporarilyUnavailableError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { settings } from '../shared/operations.mjs';

export const scope = 'trajectories:read';
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const week = 7 * 86400;

function redirectAllowed(value, allowed) {
  if (!URL.canParse(value) || value.length > 512 || /[\\#\s]/.test(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.href !== value) return false;
  if (url.protocol === 'https:') return allowed.includes(value);
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function checkScope(scopes) {
  if (scopes?.length && (scopes.length !== 1 || scopes[0] !== scope)) throw new InvalidScopeError('Read access only');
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
  function clean() {
    for (const table of ['pending', 'grants', 'clients'])
      run('DELETE FROM ' + table + ' WHERE expires <= ?', clock());
  }
  clean();
  const timer = setInterval(clean, 60000).unref();
  const clientsStore = {
    registerClient(c) {
      if (c.token_endpoint_auth_method !== 'none' || !c.redirect_uris?.length || c.redirect_uris.length > 8 ||
          !c.redirect_uris.every(v => redirectAllowed(v, redirects)) ||
          c.grant_types?.some(t => !['authorization_code','refresh_token'].includes(t)) ||
          c.response_types?.some(t => t !== 'code'))
        throw new InvalidClientMetadataError('Use a public client and a loopback or approved HTTPS callback');
      checkScope(c.scope?.split(' '));
      if (get('SELECT COUNT(*) n FROM clients').n >= 10000) throw new TemporarilyUnavailableError('Registration full');
      const client = {
        client_id: c.client_id, client_id_issued_at: c.client_id_issued_at,
        redirect_uris: c.redirect_uris, token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code','refresh_token'], response_types: ['code'], scope,
      };
      run('INSERT INTO clients VALUES(?,?,?)', client.client_id, JSON.stringify(client), clock() + 90 * 86400);
      return client;
    },
    getClient(id) {
      const row = get('SELECT metadata FROM clients WHERE id=? AND expires>?', id, clock());
      if (row) return JSON.parse(row.metadata);
    },
  };

  function authorize(client, params, res) {
    checkScope(params.scopes);
    if (params.resource?.href !== resource.href) throw new InvalidTargetError('Specify the MCP resource');
    if (!redirectAllowed(params.redirectUri, redirects) || !/^[\w-]{43}$/.test(params.codeChallenge) ||
        params.state?.length > 1024) throw new InvalidRequestError('Invalid authorization parameters');
    if (get('SELECT COUNT(*) n FROM pending').n >= 4096) throw new TemporarilyUnavailableError('Try again later');
    const handle = random();
    run('UPDATE clients SET expires=? WHERE id=?', clock() + 90 * 86400, client.client_id);
    run('INSERT INTO pending VALUES(?,?,?,?,?,?)', hash(handle), client.client_id, params.redirectUri,
      params.codeChallenge, params.state ?? null, clock() + 600);
    res.redirect(303, dashboard + '/mcp/consent?request=' + handle);
  }

  // Only reachable via the private dashboard socket. The dashboard owns identity
  // and namespace selection. Never take an API origin or access mode from a client.
  function consent({ request, decision, namespace, key, keyId, owner }) {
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
    url.searchParams.set('iss', resource.origin + '/');
    transaction(() => {
      run('DELETE FROM pending WHERE id=?', row.id);
      if (decision === 'deny') {
        url.searchParams.set('error','access_denied');
        return;
      }
      const config = settings.parse({ url: api, key, namespace, mode: 'read' });
      const code = random();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
      cipher.setAAD(Buffer.from(JSON.stringify([keyId, namespace, resource.href])));
      const data = Buffer.concat([iv, cipher.update(config.key), cipher.final(), cipher.getAuthTag()]);
      run(`INSERT INTO grants(id,client,owner,namespace,audience,sealed,expires,code,redirect,challenge,deadline)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`, keyId, row.client, hash(owner), namespace, resource.href, data,
           clock()+60, hash(code), row.redirect, row.challenge, clock()+week-60);
      url.searchParams.set('code',code);
    });
    return { location: url.href };
  }

  const invalid = () => new InvalidGrantError('Grant expired or unavailable');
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
    const expires = row.deadline;
    const ttl = Math.min(900, expires - clock());
    if (ttl <= 0) throw invalid();
    transaction(() => {
      run('INSERT INTO spent VALUES(?,?)', row.refresh ?? row.code, row.id);
      run(`UPDATE grants SET code=NULL,redirect=NULL,challenge=NULL,access=?,access_exp=?,refresh=?,expires=?
           WHERE id=?`, hash(access), clock()+ttl, hash(refresh), expires, row.id);
    });
    return { access_token: access, token_type: 'Bearer', refresh_token: refresh, expires_in: ttl, scope };
  }
  return {
    clientsStore, authorize, consent,
    close() { clearInterval(timer); db.close(); },
    challengeForAuthorizationCode(client, code) { return grant(client, 'code', code).challenge; },
    exchangeAuthorizationCode(client, code, verifier, redirect, target) {
      const row = grant(client,'code',code);
      if (redirect !== row.redirect || target?.href !== resource.href) throw invalid();
      return rotate(row);
    },
    exchangeRefreshToken(client, token, scopes, target) {
      checkScope(scopes);
      if (target && target.href !== resource.href) throw new InvalidTargetError('Unknown resource');
      return rotate(grant(client,'refresh',token));
    },
    revokeToken(client, {token}) {
      run('DELETE FROM grants WHERE client=? AND (access=? OR refresh=?)', client.client_id, hash(token), hash(token));
    },
    verifyAccessToken(token) {
      const row = get('SELECT * FROM grants WHERE access=? AND audience=? AND access_exp>? AND expires>?',
        hash(token), resource.href, clock(), clock());
      if (!row) throw new InvalidTokenError('Reconnect to MaxQ');
      const data = Buffer.from(row.sealed);
      const cipher = createDecipheriv('aes-256-gcm', encryptionKey, data.subarray(0,12));
      cipher.setAAD(Buffer.from(JSON.stringify([row.id, row.namespace, row.audience])));
      cipher.setAuthTag(data.subarray(-16));
      const key = Buffer.concat([cipher.update(data.subarray(12,-16)), cipher.final()]).toString();
      const config = settings.parse({ url: api, namespace: row.namespace, mode: 'read', key });
      return { clientId: row.client, scopes: [scope], expiresAt: row.access_exp, resource, config };
    },
  };
}
