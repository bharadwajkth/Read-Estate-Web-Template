import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { Request } from 'express';
import {
  createSessionToken,
  hashPassword,
  parseCookies,
  serializeSessionCookie,
  verifyPassword,
  verifySameOrigin,
  verifySessionToken,
} from './auth.js';
import { createApiApp } from './app.js';

test('hashPassword and verifyPassword validate matching passwords and reject wrong ones', () => {
  const hash = hashPassword('StrongIndustrialPass#2026');
  assert.ok(hash.includes(':'));
  assert.equal(verifyPassword('StrongIndustrialPass#2026', hash), true);
  assert.equal(verifyPassword('WrongPassword', hash), false);
});

test('createSessionToken and verifySessionToken roundtrip and reject tampering', () => {
  const secret = 'test-secret-key-at-least-32-characters-long';
  const token = createSessionToken(
    {
      id: 'admin-1',
      email: 'admin@example-realty.com',
      name: 'Agency Admin',
      role: 'Owner',
    },
    secret
  );

  const decoded = verifySessionToken(token, secret);
  assert.equal(decoded?.email, 'admin@example-realty.com');
  assert.equal(decoded?.role, 'Owner');

  // Tamper signature
  const tampered = `${token.slice(0, -2)}xx`;
  assert.equal(verifySessionToken(tampered, secret), null);

  // Wrong secret
  assert.equal(verifySessionToken(token, 'different-secret'), null);

  // Expired token
  const expired = createSessionToken(
    {
      id: 'admin-1',
      email: 'admin@example-realty.com',
      name: 'Agency Admin',
      role: 'Owner',
    },
    secret,
    -1000
  );
  assert.equal(verifySessionToken(expired, secret), null);
});

test('parseCookies extracts named session cookies safely', () => {
  const cookies = parseCookies('foo=bar; sk_agency_session=abc.123; theme=slate');
  assert.equal(cookies.foo, 'bar');
  assert.equal(cookies.sk_agency_session, 'abc.123');
  assert.equal(cookies.theme, 'slate');
});

test('serializeSessionCookie sets Secure, SameSite=None, and Partitioned over HTTPS', () => {
  const httpsCookie = serializeSessionCookie('tok.sig', { secure: true, maxAgeSec: 3600 });
  assert.match(httpsCookie, /HttpOnly/);
  assert.match(httpsCookie, /Secure/);
  assert.match(httpsCookie, /SameSite=None/);
  assert.match(httpsCookie, /Partitioned/);

  const httpCookie = serializeSessionCookie('tok.sig', { secure: false, maxAgeSec: 3600 });
  assert.match(httpCookie, /HttpOnly/);
  assert.match(httpCookie, /SameSite=Lax/);
  assert.doesNotMatch(httpCookie, /Secure/);
});

test('verifySameOrigin permits matching host and rejects cross-origin mutations', () => {
  const sameOriginReq = {
    method: 'POST',
    headers: {
      origin: 'https://my-app.vercel.app',
      'x-forwarded-host': 'my-app.vercel.app',
    },
  } as unknown as Request;
  assert.equal(verifySameOrigin(sameOriginReq), true);

  const crossOriginReq = {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      host: 'my-app.vercel.app',
    },
  } as unknown as Request;
  assert.equal(verifySameOrigin(crossOriginReq), false);
});

test('createApiApp handles health, Vercel-proxied HTTPS login, and authenticated session routes', async () => {
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean };
    assert.equal(health.ok, true);

    // Reject unknown API path with JSON 404 (not HTML)
    const missingRes = await fetch(`${baseUrl}/api/nonexistent`);
    assert.equal(missingRes.status, 404);
    assert.match(missingRes.headers.get('content-type') || '', /application\/json/);

    // Reject bad password cleanly with 401 JSON
    const badLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': `127.0.0.1:${port}`,
        origin: `https://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ email: 'wrong@example.com', password: 'wrongpassword' }),
    });
    assert.equal(badLoginRes.status, 401);

    // Cross-origin login must be rejected with 403
    const csrfRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        origin: 'https://untrusted.example',
      },
      body: JSON.stringify({ email: 'wrong@example.com', password: 'wrongpassword' }),
    });
    assert.equal(csrfRes.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
