'use strict';

/**
 * Fresh Reviews Popup — backend service (v1 foundation)
 *
 * Standard library only (node:http). Run:  node server.js
 * Local dev with sample data:              MOCK=1 node server.js
 *
 * Routes:
 *   GET  /api/reviews?placeId=...   Reviews JSON for the widget (cached 24h
 *                                    per place; see cache.js). This is the
 *                                    same JSON shape the widget core consumes.
 *   GET  /api/places/search?q=...   Place lookup for the app settings screen.
 *   POST /api/instances/config      Settings panel reports the business a
 *                                    site picked, keyed by app instanceId
 *                                    (see instances.js). Used so the
 *                                    app-removed webhook knows whose
 *                                    cached data to purge.
 *   GET  /api/plan?instanceId=...   STUB: plan/entitlement check (TODO).
 *   POST /webhooks/wix/app-installed   Creates the instance record.
 *   POST /webhooks/wix/app-removed     Deletes the instance record and
 *                                    purges its cached reviews payload.
 *   GET  /health                    { ok: true, source: 'places'|'mock' }
 *   GET  /preview/  and  /widget/   Static files for local development.
 *
 * Wix webhooks arrive as a signed JWT (RS256) in the request body,
 * verified against the app's public key (WIX_PUBLIC_KEY). The decoded
 * envelope carries instanceId and eventType. See handleWixWebhook.
 *
 * In production the widget runs on customer sites, so /api/* answers with
 * Access-Control-Allow-Origin: *. Nothing secret is ever returned: the
 * Google API key stays server-side.
 *
 * Configuration (environment; see .env.example):
 *   PORT                 default 4173
 *   GOOGLE_PLACES_API_KEY  required unless MOCK=1
 *   MOCK=1               use the sample fixture instead of Google
 *   CACHE_FILE           default ./cache.json
 *   CACHE_TTL_MS         default 86400000 (24h)
 *   INSTANCES_FILE       default ./instances.json
 *   WIX_PUBLIC_KEY       PEM public key from the app dashboard (Webhooks
 *                        page). When unset, webhooks are accepted
 *                        UNVERIFIED (local development only) and a warning
 *                        is logged for every delivery.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const { createDataSource } = require('./data-source');
const { TtlCache } = require('./cache');
const { InstanceStore } = require('./instances');

// Minimal .env loader (KEY=VALUE lines) so there are zero dependencies.
(function loadDotEnv() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    for (const line of raw.split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  } catch (e) { /* no .env file: fine */ }
})();

const PORT = parseInt(process.env.PORT || '4173', 10);
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS || String(24 * 60 * 60 * 1000), 10);
const CACHE_FILE = process.env.CACHE_FILE || path.join(__dirname, 'cache.json');
const INSTANCES_FILE = process.env.INSTANCES_FILE || path.join(__dirname, 'instances.json');
// PEM public key for verifying Wix webhook JWTs. Dashboards commonly hand
// it over with literal "\n" escapes when pasted into an env var; restore
// real newlines either way.
const WIX_PUBLIC_KEY = process.env.WIX_PUBLIC_KEY
  ? process.env.WIX_PUBLIC_KEY.replace(/\\n/g, '\n')
  : null;

const { source, kind } = createDataSource(process.env);
const cache = new TtlCache({ file: CACHE_FILE, ttlMs: CACHE_TTL_MS });
const instances = new InstanceStore({ file: INSTANCES_FILE });

const APP_ROOT = path.join(__dirname, '..');
const STATIC_DIRS = {
  '/preview/': path.join(APP_ROOT, 'preview'),
  '/widget/': path.join(APP_ROOT, 'widget')
};
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8'
};

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  }, extraHeaders || {}));
  res.end(body);
}

async function handleReviews(req, res, url) {
  const placeId = url.searchParams.get('placeId');
  if (!placeId) {
    return sendJson(res, 400, { error: 'Missing required query parameter: placeId' });
  }
  const cacheKey = 'reviews:' + placeId;
  const cached = cache.get(cacheKey);
  if (cached) {
    return sendJson(res, 200, cached, { 'Cache-Control': 'public, max-age=3600', 'X-Cache': 'HIT' });
  }
  try {
    const payload = await source.getPlaceReviews(placeId);
    cache.set(cacheKey, payload);
    return sendJson(res, 200, payload, { 'Cache-Control': 'public, max-age=3600', 'X-Cache': 'MISS' });
  } catch (err) {
    return sendJson(res, 502, { error: String(err && err.message ? err.message : err) });
  }
}

async function handlePlaceSearch(req, res, url) {
  const q = url.searchParams.get('q');
  if (!q) {
    return sendJson(res, 400, { error: 'Missing required query parameter: q' });
  }
  try {
    const results = await source.searchPlaces(q);
    return sendJson(res, 200, { results });
  } catch (err) {
    return sendJson(res, 502, { error: String(err && err.message ? err.message : err) });
  }
}

function handlePlanStub(req, res, url) {
  // TODO(plan-gating): look up the Wix app instance (instanceId) and return
  // its current plan so the settings UI and widget can gate features
  // (refresh frequency, locations count, branding). Until Wix billing is
  // wired, every instance is treated as the free plan by the clients.
  return sendJson(res, 501, {
    error: 'Not implemented yet',
    todo: 'Resolve instanceId to a Wix billing plan via the Wix App Instances API.'
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function base64UrlDecode(segment) {
  return Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/**
 * Verify (when WIX_PUBLIC_KEY is configured) and decode a Wix webhook
 * body. Wix sends the whole body as an RS256-signed JWT whose payload is
 * { data: "<json string>", iat, exp }; parsing `data` yields the event
 * envelope { instanceId, eventType, data }. A plain JSON body carrying
 * instanceId/eventType directly is also accepted (local testing).
 *
 * Returns { envelope, verified } or throws an Error with .status set.
 */
function decodeWixWebhook(rawBody) {
  const body = String(rawBody || '').trim();
  if (!body) {
    const err = new Error('Empty webhook body');
    err.status = 400;
    throw err;
  }
  if (body.startsWith('{')) {
    // Plain-JSON envelopes are a local-testing convenience only. When a
    // public key is configured, real deliveries are signed JWTs and an
    // unsigned body must not be able to delete anyone's data.
    if (WIX_PUBLIC_KEY) {
      const err = new Error('Webhook must be a signed JWT');
      err.status = 401;
      throw err;
    }
    try {
      return { envelope: JSON.parse(body), verified: false };
    } catch (e) {
      const err = new Error('Webhook body is not valid JSON');
      err.status = 400;
      throw err;
    }
  }
  const parts = body.split('.');
  if (parts.length !== 3) {
    const err = new Error('Webhook body is neither JSON nor a JWT');
    err.status = 400;
    throw err;
  }
  let verified = false;
  if (WIX_PUBLIC_KEY) {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(parts[0] + '.' + parts[1]);
    let ok = false;
    try {
      ok = verifier.verify(WIX_PUBLIC_KEY, base64UrlDecode(parts[2]));
    } catch (e) {
      ok = false;
    }
    if (!ok) {
      const err = new Error('Webhook signature verification failed');
      err.status = 401;
      throw err;
    }
    verified = true;
  }
  let claims;
  try {
    claims = JSON.parse(base64UrlDecode(parts[1]).toString('utf8'));
  } catch (e) {
    const err = new Error('Webhook JWT payload is not valid JSON');
    err.status = 400;
    throw err;
  }
  if (claims.exp && claims.exp * 1000 < Date.now()) {
    const err = new Error('Webhook JWT has expired');
    err.status = 401;
    throw err;
  }
  let envelope = claims;
  if (typeof claims.data === 'string') {
    try {
      envelope = JSON.parse(claims.data);
    } catch (e) {
      const err = new Error('Webhook JWT data claim is not valid JSON');
      err.status = 400;
      throw err;
    }
  } else if (claims.data && typeof claims.data === 'object' && !claims.eventType) {
    envelope = claims.data;
  }
  return { envelope, verified };
}

/** 'AppRemoved', 'wix.app.v1.app_removed', ... -> 'appremoved' style key. */
function normalizeEventType(eventType) {
  return String(eventType || '').toLowerCase().replace(/[^a-z]/g, '');
}

async function handleWixWebhook(req, res, url) {
  const rawBody = await readBody(req);
  let decoded;
  try {
    decoded = decodeWixWebhook(rawBody);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message });
  }
  const { envelope, verified } = decoded;
  if (!verified) {
    console.warn('[webhooks] WARNING: accepted an UNVERIFIED webhook ' +
      '(WIX_PUBLIC_KEY is not configured). Set it before real traffic.');
  }
  const instanceId = envelope.instanceId || null;
  // The route itself names the event when the payload omits eventType
  // (the Dev Center webhook subscriptions are per-event callback URLs).
  let eventKey = normalizeEventType(envelope.eventType);
  if (!eventKey && url.pathname.endsWith('/app-installed')) eventKey = 'appinstalled';
  if (!eventKey && url.pathname.endsWith('/app-removed')) eventKey = 'appremoved';

  if (!instanceId) {
    return sendJson(res, 400, { error: 'Webhook envelope has no instanceId' });
  }

  if (eventKey.endsWith('appinstalled') || eventKey.endsWith('appinstanceinstalled')) {
    const rec = instances.ensure(instanceId);
    console.log('[webhooks] app installed, instance ' + instanceId);
    return sendJson(res, 200, { ok: true, event: 'app-installed', instanceId, created: !!rec });
  }

  if (eventKey.endsWith('appremoved') || eventKey.endsWith('appinstanceremoved')) {
    // Privacy promise: when the app is uninstalled, the site's record is
    // deleted and its cached review payload is purged, so we stop holding
    // (and stop refreshing) that business's data on the site's behalf.
    const removed = instances.delete(instanceId);
    let purgedPlaceId = null;
    if (removed && removed.placeId) {
      cache.delete('reviews:' + removed.placeId);
      purgedPlaceId = removed.placeId;
    }
    console.log('[webhooks] app removed, instance ' + instanceId +
      (purgedPlaceId ? '; purged cached reviews for ' + purgedPlaceId : '; no configured place to purge'));
    return sendJson(res, 200, {
      ok: true,
      event: 'app-removed',
      instanceId,
      hadRecord: !!removed,
      purgedPlaceId
    });
  }

  console.log('[webhooks] ignoring event "' + (envelope.eventType || eventKey) +
    '" for instance ' + instanceId);
  return sendJson(res, 200, { ok: true, ignored: true, eventType: envelope.eventType || null });
}

/**
 * Extract an instanceId from a Wix access token sent by the settings
 * panel via the SDK client's fetchWithAuth (Authorization header). Per
 * Wix's docs the instanceId is not exposed to frontend code directly;
 * the backend identifies the instance from the token. Frontend access
 * tokens are JWTs, and app-context tokens carry the instance in their
 * claims; when the claim is absent we report the instance as unidentified
 * rather than trusting a client-supplied id.
 */
function instanceIdFromAuthHeader(req) {
  const header = req.headers.authorization || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(base64UrlDecode(parts[1]).toString('utf8'));
    if (claims.instanceId) return String(claims.instanceId);
    if (claims.data && typeof claims.data === 'object' && claims.data.instanceId) {
      return String(claims.data.instanceId);
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function handleInstanceConfig(req, res) {
  const raw = await readBody(req);
  let body = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch (e) {
    return sendJson(res, 400, { error: 'Body must be JSON' });
  }
  const placeId = typeof body.placeId === 'string' ? body.placeId : null;
  const businessName = typeof body.businessName === 'string' ? body.businessName : null;
  if (!placeId) {
    return sendJson(res, 400, { error: 'Missing required field: placeId' });
  }
  // Prefer the instance identified from the Wix access token; fall back
  // to an explicitly supplied instanceId (used by the local test harness;
  // the worst a forged id can do is mislabel which cache entry a future
  // app-removed purge targets).
  const instanceId = instanceIdFromAuthHeader(req) ||
    (typeof body.instanceId === 'string' && body.instanceId ? body.instanceId : null);
  if (!instanceId) {
    return sendJson(res, 200, { ok: true, identified: false });
  }
  instances.setConfig(instanceId, { placeId, businessName });
  console.log('[instances] config for ' + instanceId + ' -> ' + placeId);
  return sendJson(res, 200, { ok: true, identified: true, instanceId });
}

function serveStatic(req, res, url) {
  for (const [prefix, dir] of Object.entries(STATIC_DIRS)) {
    if (!url.pathname.startsWith(prefix)) continue;
    let rel = decodeURIComponent(url.pathname.slice(prefix.length));
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const filePath = path.normalize(path.join(dir, rel));
    if (!filePath.startsWith(dir)) return sendJson(res, 403, { error: 'Forbidden' });
    fs.readFile(filePath, (err, data) => {
      if (err) return sendJson(res, 404, { error: 'Not found: ' + url.pathname });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
      res.end(data);
    });
    return true;
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept'
    });
    return res.end();
  }

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, source: kind });
    }
    if (req.method === 'GET' && url.pathname === '/api/reviews') {
      return await handleReviews(req, res, url);
    }
    if (req.method === 'GET' && url.pathname === '/api/places/search') {
      return await handlePlaceSearch(req, res, url);
    }
    if (req.method === 'GET' && url.pathname === '/api/plan') {
      return handlePlanStub(req, res, url);
    }
    if (req.method === 'GET' && (url.pathname === '/settings' || url.pathname === '/settings.html')) {
      // The app settings panel (Wix settings action button Panel URL).
      const settingsPath = path.join(__dirname, 'settings.html');
      return fs.readFile(settingsPath, (err, data) => {
        if (err) return sendJson(res, 404, { error: 'Settings page not installed' });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(data);
      });
    }
    if (req.method === 'GET' && (url.pathname === '/privacy' || url.pathname === '/privacy.html')) {
      // Public privacy policy page (linked from the Wix Dev Center listing).
      const privacyPath = path.join(__dirname, 'privacy.html');
      return fs.readFile(privacyPath, (err, data) => {
        if (err) return sendJson(res, 404, { error: 'Privacy policy not installed' });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(data);
      });
    }
    if (req.method === 'GET' && url.pathname === '/widget.js') {
      // The hosted widget script (Wix Custom Element script URL). In the
      // deployed repo layout the file sits next to server.js; in the local
      // workspace layout it lives in ../widget/. Try both, repo first.
      const candidates = [
        path.join(__dirname, 'reviews-widget-core.js'),
        path.join(__dirname, '..', 'widget', 'reviews-widget-core.js')
      ];
      const widgetPath = candidates.find((p) => fs.existsSync(p));
      if (!widgetPath) return sendJson(res, 404, { error: 'Widget script not installed' });
      return fs.readFile(widgetPath, (err, data) => {
        if (err) return sendJson(res, 404, { error: 'Widget script not installed' });
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=3600'
        });
        res.end(data);
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/instances/config') {
      return await handleInstanceConfig(req, res);
    }
    if (req.method === 'POST' && url.pathname.startsWith('/webhooks/wix/')) {
      return await handleWixWebhook(req, res, url);
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(302, { Location: '/preview/' });
      return res.end();
    }
    if (req.method === 'GET' && serveStatic(req, res, url)) return;
    return sendJson(res, 404, { error: 'Not found: ' + url.pathname });
  } catch (err) {
    return sendJson(res, 500, { error: String(err && err.message ? err.message : err) });
  }
});

server.listen(PORT, () => {
  console.log('Fresh Reviews Popup server listening on http://localhost:' + PORT +
    ' (data source: ' + kind + ', cache TTL ' + CACHE_TTL_MS + 'ms)');
});
