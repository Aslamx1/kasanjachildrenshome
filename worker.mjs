import { createServer } from 'node:http';
import { env as bindings } from 'cloudflare:workers';
import { handleAsNodeRequest } from 'cloudflare:node';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createAuthHandler } from './worker-auth.mjs';
import { createDashboardHandler } from './worker-dashboard.mjs';
import { createAirtelPaymentHandler, syncPendingAirtelPayments } from './worker-airtel.mjs';

globalThis.__KCH_RUNTIME__ = bindings;

const { createApp } = await import('./server/app.js');
const app = createApp();
const apiServer = createServer(app);
const apiServerPort = 3000;
apiServer.listen(apiServerPort);
const handleAuthRequest = createAuthHandler({ bcrypt, jwt });
const handleDashboardRequest = createDashboardHandler({ jwt });
const handleAirtelPaymentRequest = createAirtelPaymentHandler();

export default {
  async fetch(request, runtime, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/auth/')) {
      const authResponse = await handleAuthRequest(request, runtime);
      if (authResponse) return authResponse;
    }
    if (pathname === '/api/dashboard/me') {
      const dashboardResponse = await handleDashboardRequest(request, runtime);
      if (dashboardResponse) return dashboardResponse;
    }
    if (pathname.startsWith('/api/payments/airtel')) {
      const paymentResponse = await handleAirtelPaymentRequest(request, runtime);
      if (paymentResponse) return paymentResponse;
    }
    return handleAsNodeRequest(apiServerPort, request);
  },
  async scheduled(controller, runtime, ctx) {
    ctx.waitUntil(syncPendingAirtelPayments(runtime));
  }
};
