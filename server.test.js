'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { createPortalServer } = require('./server');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmfic-portal-test-'));
const server = createPortalServer({
  username: 'test-admin',
  password: 'a-test-password-long-enough',
  dataDir
});
let baseUrl;
let token;

before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function request(route, options = {}) {
  const response = await fetch(baseUrl + route, {
    ...options,
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
  return { response, body: await response.json() };
}

test('serves a standalone page without Apps Script includes or duplicate calculator scripts', async () => {
  const response = await fetch(baseUrl + '/');
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.doesNotMatch(html, /<\?!= include\(/);
  assert.doesNotMatch(html, /google\.script\.run/);
  assert.equal((html.match(/let sessionToken = '';/g) || []).length, 1);
  assert.match(html, /class="login-image-panel"/);
  assert.match(html, /id="passwordVisibilityToggle"/);
});

test('serves the login background image', async () => {
  const response = await fetch(baseUrl + '/assets/nmfic-building.jpeg');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /image\/jpeg/);
  assert.ok((await response.arrayBuffer()).byteLength > 0);
});

test('authenticates, persists researcher activity, and revokes sessions', async () => {
  const invalid = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'test-admin', password: 'wrong-password' })
  });
  assert.equal(invalid.response.status, 401);

  const login = await request('/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'test-admin', password: 'a-test-password-long-enough' })
  });
  assert.equal(login.response.status, 200);
  token = login.body.token;
  assert.match(token, /^[a-f0-9]{64}$/);

  const researcher = await request('/api/researcher', {
    method: 'POST',
    body: JSON.stringify({ name: '  Test   Researcher  ' })
  });
  assert.equal(researcher.response.status, 200);
  assert.equal(researcher.body.researcherName, 'Test Researcher');

  const access = await request('/api/calculator-access', {
    method: 'POST',
    body: JSON.stringify({ calculator: 'thermal test' })
  });
  assert.equal(access.response.status, 200);

  const store = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
  assert.equal(store.activity.length, 2);
  assert.equal(store.activity[1].calculator, 'thermal test');

  const logout = await request('/api/logout', { method: 'POST' });
  assert.equal(logout.body.ok, true);
  const session = await request('/api/session');
  assert.equal(session.response.status, 401);
});

test('requires a long administrator password', () => {
  assert.throws(
    () => createPortalServer({ username: 'admin', password: 'short', dataDir }),
    /at least 12 characters/
  );
});
