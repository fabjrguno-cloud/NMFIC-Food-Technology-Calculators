'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = __dirname;
const MAX_BODY_BYTES = 1024 * 1024;
const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

function readStore(dataFile) {
  if (!fs.existsSync(dataFile)) {
    return { sessions: [], activity: [], formulations: [], thermalCalculations: [] };
  }

  const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  for (const key of ['sessions', 'activity', 'formulations', 'thermalCalculations']) {
    if (!Array.isArray(parsed[key])) throw new Error('The saved data file is missing its "' + key + '" list.');
  }
  return parsed;
}

function writeJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(payload));
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    let tooLarge = false;
    request.setEncoding('utf8');
    request.on('data', chunk => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      if (!tooLarge) body += chunk;
    });
    request.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('Request body is too large.'), { statusCode: 413 }));
        return;
      }
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 }));
      }
    });
    request.on('error', reject);
  });
}

function getBearerToken(request) {
  const header = String(request.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function renderPage() {
  const read = filename => fs.readFileSync(path.join(ROOT, filename), 'utf8');
  const index = read('Index.html');
  const styles = read('Styles.html');
  const dashboard = read('Dashboard.html').replace(/<script>\s*[\s\S]*?<\/script>/, '');
  const javascript = read('JavaScript.html');

  const html = index
    .replace("<?!= include('Styles'); ?>", styles)
    .replace("<?!= include('Dashboard'); ?>", dashboard)
    .replace("<?!= include('JavaScript'); ?>", javascript);
  if (html.includes('<?!= include(')) throw new Error('An Apps Script template include was not resolved.');
  return html;
}

function createPortalServer(options) {
  const username = String(options.username || '').trim();
  const password = String(options.password || '');
  const dataDir = path.resolve(options.dataDir);
  if (!username) throw new Error('An administrator username is required.');
  if (password.length < 12) throw new Error('The administrator password must be at least 12 characters.');

  fs.mkdirSync(dataDir, { recursive: true });
  const dataFile = path.join(dataDir, 'store.json');
  const store = readStore(dataFile);
  const passwordSalt = crypto.randomBytes(16);
  const passwordHash = crypto.scryptSync(password, passwordSalt, 64);
  let writeQueue = Promise.resolve();

  function persistStore() {
    const snapshot = JSON.stringify(store, null, 2);
    const temporaryFile = dataFile + '.' + crypto.randomUUID() + '.tmp';
    const write = writeQueue.then(async () => {
      await fs.promises.writeFile(temporaryFile, snapshot, { mode: 0o600 });
      await fs.promises.rename(temporaryFile, dataFile);
    });
    writeQueue = write.catch(() => {});
    return write;
  }

  function findSession(request) {
    const token = getBearerToken(request);
    if (!token) return null;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const session = store.sessions.find(item => item.tokenHash === tokenHash);
    if (!session || session.revoked || session.expiresAt <= Date.now()) return null;
    return session;
  }

  function requireSession(request, response) {
    const session = findSession(request);
    if (!session) {
      writeJson(response, 401, { ok: false, message: 'Your session has expired. Please sign in again.' });
      return null;
    }
    return session;
  }

  async function handleRequest(request, response) {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/favicon.ico') {
      response.writeHead(204);
      response.end();
      return;
    }

    if (request.method === 'GET' && url.pathname === '/assets/nmfic-building.jpeg') {
      const image = fs.readFileSync(path.join(ROOT, 'assets', 'nmfic-building.jpeg'));
      response.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(image);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'GET' && url.pathname === '/api/health') {
        writeJson(response, 200, { ok: true });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/login') {
        const body = await readRequestBody(request);
        const suppliedUser = String(body.username || '').trim();
        const suppliedPassword = String(body.password || '');
        const suppliedHash = crypto.scryptSync(suppliedPassword, passwordSalt, 64);
        const usernameMatches = suppliedUser.toLowerCase() === username.toLowerCase();
        const passwordMatches = crypto.timingSafeEqual(suppliedHash, passwordHash);
        if (!usernameMatches || !passwordMatches) {
          writeJson(response, 401, { ok: false, message: 'Invalid administrator credentials.' });
          return;
        }

        const token = crypto.randomBytes(32).toString('hex');
        const session = {
          tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
          username,
          researcherName: '',
          createdAt: Date.now(),
          expiresAt: Date.now() + SESSION_LIFETIME_MS,
          revoked: false
        };
        store.sessions.push(session);
        await persistStore();
        writeJson(response, 200, { ok: true, token, username, role: 'Admin', researcherName: '' });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/session') {
        const session = requireSession(request, response);
        if (session) {
          writeJson(response, 200, {
            ok: true,
            username: session.username,
            role: 'Admin',
            researcherName: session.researcherName
          });
        }
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/logout') {
        const token = getBearerToken(request);
        const tokenHash = token ? crypto.createHash('sha256').update(token).digest('hex') : '';
        const session = store.sessions.find(item => item.tokenHash === tokenHash && !item.revoked);
        if (session) {
          session.revoked = true;
          await persistStore();
        }
        writeJson(response, 200, { ok: true });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/researcher') {
        const session = requireSession(request, response);
        if (!session) return;
        const body = await readRequestBody(request);
        const name = String(body.name || '').trim().replace(/\s+/g, ' ');
        if (name.length < 2 || name.length > 100) {
          writeJson(response, 400, { ok: false, message: 'Enter a valid researcher name (2–100 characters).' });
          return;
        }
        session.researcherName = name;
        store.activity.push({
          timestamp: new Date().toISOString(),
          username: session.username,
          researcherName: name,
          activity: 'LOGIN',
          calculator: ''
        });
        await persistStore();
        writeJson(response, 200, { ok: true, username: session.username, researcherName: name });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/calculator-access') {
        const session = requireSession(request, response);
        if (!session) return;
        if (!session.researcherName) {
          writeJson(response, 400, { ok: false, message: 'Save the technical researcher name before opening a calculator.' });
          return;
        }
        const body = await readRequestBody(request);
        const calculator = String(body.calculator || '').trim().replace(/\s+/g, ' ');
        if (!calculator || calculator.length > 180) {
          writeJson(response, 400, { ok: false, message: 'A valid calculator name is required.' });
          return;
        }
        store.activity.push({
          timestamp: new Date().toISOString(),
          username: session.username,
          researcherName: session.researcherName,
          activity: 'CALCULATOR_OPEN',
          calculator
        });
        await persistStore();
        writeJson(response, 200, { ok: true, calculator, researcherName: session.researcherName });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/formulations') {
        const session = requireSession(request, response);
        if (!session) return;
        const body = await readRequestBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          writeJson(response, 400, { ok: false, message: 'Formulation data must be an object.' });
          return;
        }
        store.formulations.push({ timestamp: new Date().toISOString(), username: session.username, data: body });
        await persistStore();
        writeJson(response, 201, { ok: true });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/thermal-calculations') {
        const session = requireSession(request, response);
        if (!session) return;
        const body = await readRequestBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          writeJson(response, 400, { ok: false, message: 'Thermal calculation data must be an object.' });
          return;
        }
        store.thermalCalculations.push({ timestamp: new Date().toISOString(), username: session.username, data: body });
        await persistStore();
        writeJson(response, 201, { ok: true });
        return;
      }

      writeJson(response, 404, { ok: false, message: 'API route not found.' });
      return;
    }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = renderPage();
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin'
      });
      response.end(html);
      return;
    }

    writeJson(response, 404, { ok: false, message: 'Page not found.' });
  }

  return http.createServer((request, response) => {
    handleRequest(request, response).catch(error => {
      if (!response.headersSent) {
        writeJson(response, error.statusCode || 500, {
          ok: false,
          message: error.statusCode ? error.message : 'The server could not complete the request.'
        });
      } else {
        response.destroy(error);
      }
    });
  });
}

if (require.main === module) {
  const username = process.env.NMFIC_ADMIN_USERNAME || 'USTP_NMFIC';
  const password = process.env.NMFIC_ADMIN_PASSWORD || '';
  const dataDir = process.env.NMFIC_DATA_DIR || path.join(ROOT, 'data');
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';

  try {
    const server = createPortalServer({ username, password, dataDir });
    server.listen(port, host, () => {
      console.log('NMFIC Portal is listening on http://' + host + ':' + port);
      console.log('Persistent data directory: ' + path.resolve(dataDir));
    });
  } catch (error) {
    console.error('Unable to start the NMFIC Portal: ' + error.message);
    process.exitCode = 1;
  }
}

module.exports = { createPortalServer };
