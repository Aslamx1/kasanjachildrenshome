import { createServer } from 'node:http';
import { env as bindings } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createAuthHandler } from './worker-auth.mjs';
import { createDashboardHandler } from './worker-dashboard.mjs';
import { createAirtelPaymentHandler, syncPendingAirtelPayments } from './worker-airtel.mjs';

globalThis.__KCH_RUNTIME__ = bindings;

const { createApp } = await import('./server/app.js');
const app = createApp();
const apiServerPort = 3000;
const omittedRequestHeaders = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);
const handleAuthRequest = createAuthHandler({ bcrypt, jwt });
const handleDashboardRequest = createDashboardHandler({ jwt });
const handleAirtelPaymentRequest = createAirtelPaymentHandler();

function getWorkerRouteHandler(method, pathname) {
  if (
    (method === 'GET' && ['/api/auth/legal', '/api/auth/me'].includes(pathname)) ||
    (method === 'POST' && ['/api/auth/login', '/api/auth/signup', '/api/auth/logout', '/api/auth/cookie-consent'].includes(pathname))
  ) {
    return handleAuthRequest;
  }
  if (pathname === '/api/dashboard/me') return handleDashboardRequest;
  if (
    ['/api/payments/airtel/config', '/api/payments/airtel/start'].includes(pathname) ||
    /^\/api\/payments\/airtel\/status\/[0-9a-f-]{36}$/i.test(pathname)
  ) {
    return handleAirtelPaymentRequest;
  }
  return null;
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

async function createWorkerRequest(nodeRequest) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(nodeRequest.headers)) {
    if (omittedRequestHeaders.has(name.toLowerCase())) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (typeof value === 'string') {
      headers.set(name, value);
    }
  }

  const method = nodeRequest.method || 'GET';
  const requestInit = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    requestInit.body = await readRequestBody(nodeRequest);
  }

  return new Request(
    new URL(nodeRequest.url || '/', 'https://kch.internal'),
    requestInit
  );
}

const apiServer = createServer(async (nodeRequest, nodeResponse) => {
  const pathname = new URL(nodeRequest.url || '/', 'https://kch.internal').pathname;
  if (pathname === '/__node-bridge-check') {
    nodeResponse.statusCode = 200;
    nodeResponse.setHeader('Content-Type', 'text/plain; charset=utf-8');
    nodeResponse.end('node-bridge-ok');
    return;
  }
  const workerRouteHandler = getWorkerRouteHandler(nodeRequest.method || 'GET', pathname);

  if (!workerRouteHandler) {
    app(nodeRequest, nodeResponse);
    return;
  }

  try {
    const workerRequest = await createWorkerRequest(nodeRequest);
    const response = await workerRouteHandler(workerRequest, bindings);
    if (!response) throw new Error('Worker route did not handle its matched request.');

    const cookies = response.headers.getSetCookie?.();
    const cookieHeader = response.headers.get('set-cookie');
    response.headers.forEach((value, name) => {
      if (name.toLowerCase() !== 'set-cookie') nodeResponse.setHeader(name, value);
    });
    if (cookies?.length) nodeResponse.setHeader('Set-Cookie', cookies);
    else if (cookieHeader) nodeResponse.setHeader('Set-Cookie', cookieHeader);
    nodeResponse.statusCode = response.status;
    nodeResponse.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('Worker API request failed:', error);
    if (nodeResponse.headersSent) {
      nodeResponse.destroy(error);
      return;
    }
    nodeResponse.statusCode = 500;
    nodeResponse.setHeader('Content-Type', 'application/json; charset=utf-8');
    nodeResponse.end(JSON.stringify({ message: 'Internal server error' }));
  }
});
apiServer.listen(apiServerPort);

const apiHandler = httpServerHandler({ port: apiServerPort });
apiHandler.scheduled = async (controller, runtime, ctx) => {
  ctx.waitUntil(syncPendingAirtelPayments(runtime));
};

export default apiHandler;
