// Shared helpers for the integration tests.
//
// Each test file starts the REAL server (server.js) as a child process against its own,
// uniquely named throw-away database, then talks to it over HTTP. The child is started with an
// empty working directory and a minimal environment, so the project's .env (real SMTP / R2 /
// payment credentials) can never be loaded: mail, R2 and the payment gateways are all off unless
// a test switches them on explicitly.
//
// Requires a MongoDB that is safe to write to (default: mongodb://127.0.0.1:27555). Start one with
//   npm run test:mongo
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');

export const MONGO_BASE = process.env.TEST_MONGO_URL || 'mongodb://127.0.0.1:27555';
export const JWT_SECRET = 'test-secret-'.padEnd(64, 'x');
export const ADMIN_PASSWORD = 'TestAdmin#2026';
export const TEST_DB_PREFIX = 'streamconf_test_';

// Never run against the development database or a shared system MongoDB by accident.
if (/:(27099|27017)(\/|$)/.test(MONGO_BASE) && process.env.TEST_ALLOW_ANY_MONGO !== '1') {
  throw new Error(`Refusing to run tests against ${MONGO_BASE}. Use a throw-away MongoDB (npm run test:mongo).`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `check` until it returns a truthy value (or throws after the timeout). */
export async function waitFor(check, { timeout = 8000, interval = 100, message = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${message}`);
    await sleep(interval);
  }
}

export async function startServer(extraEnv = {}) {
  const port = await freePort();
  const dbName = `${TEST_DB_PREFIX}${crypto.randomBytes(5).toString('hex')}`;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-test-'));
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    PORT: String(port),
    DATABASE_URL: `${MONGO_BASE}/${dbName}`,
    JWT_SECRET,
    ADMIN_INITIAL_PASSWORD: ADMIN_PASSWORD,
    ...extraEnv
  };

  const logs = [];
  const baseUrl = `http://127.0.0.1:${port}`;
  let child;
  let exited = true;

  // Spawns the real server and waits until /health answers. Used for the first boot and for restart().
  async function boot(overrides = {}) {
    exited = false;
    const thisChild = spawn(process.execPath, [path.join(backendDir, 'server.js')], { cwd, env: { ...env, ...overrides } });
    child = thisChild;
    thisChild.stdout.on('data', (chunk) => logs.push(String(chunk)));
    thisChild.stderr.on('data', (chunk) => logs.push(String(chunk)));
    thisChild.on('exit', () => { if (child === thisChild) exited = true; });
    await waitFor(async () => {
      if (exited) throw new Error(`Server exited during start-up:\n${logs.join('')}`);
      try {
        const res = await fetch(`${baseUrl}/health`);
        return res.ok;
      } catch {
        return false;
      }
    }, { timeout: 40000, interval: 200, message: 'server to start' });
  }

  async function halt() {
    if (!exited) {
      const old = child;
      old.kill('SIGTERM');
      await waitFor(() => exited, { timeout: 5000, message: 'server to stop' }).catch(() => old.kill('SIGKILL'));
    }
  }

  await boot();

  /** Stops the server process and starts it again on the SAME database (start-up migrations run again). */
  async function restart(overrides = {}) {
    await halt();
    logs.push('\n=== server restarted ===\n');
    await boot(overrides);
  }

  async function api(method, url, { token, json, raw, headers = {}, form } = {}) {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    let body;
    if (form !== undefined) {
      body = form;
    } else if (raw !== undefined) {
      body = raw;
    } else if (json !== undefined) {
      body = JSON.stringify(json);
      h['content-type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${url}`, { method, headers: h, body });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, headers: res.headers, data };
  }

  async function login(username, password) {
    const res = await api('POST', '/api/auth/login', { json: { username, password } });
    if (res.status !== 200) throw new Error(`login failed for ${username}: ${res.status} ${JSON.stringify(res.data)}`);
    return res.data.token;
  }

  let dbConnected = false;
  async function connectDb() {
    if (!dbConnected) {
      await mongoose.connect(`${MONGO_BASE}/${dbName}`);
      dbConnected = true;
    }
    return mongoose.connection;
  }

  async function stop() {
    await halt();
    if (dbConnected) {
      if (!mongoose.connection.name.startsWith(TEST_DB_PREFIX)) {
        throw new Error('Refusing to drop a database that is not a test database');
      }
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
      dbConnected = false;
    } else {
      const conn = await mongoose.createConnection(`${MONGO_BASE}/${dbName}`).asPromise();
      await conn.dropDatabase();
      await conn.close();
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  }

  return { baseUrl, port, dbName, api, login, connectDb, stop, restart, logs: () => logs.join('') };
}
