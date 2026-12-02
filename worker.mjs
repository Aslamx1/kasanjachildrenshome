import { createServer } from 'node:http';
import { env as bindings } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createAuthHandler } from './worker-auth.mjs';

globalThis.__KCH_RUNTIME__ = bindings;

const { createApp } = await import('./server/app.js');
const app = createApp();
const apiServer = createServer(app);
const apiHandler = httpServerHandler(apiServer);
const handleAuthRequest = createAuthHandler({ bcrypt, jwt });

export default {
  async fetch(request, runtime, ctx) {
    const authResponse = await handleAuthRequest(request, runtime);
    if (authResponse) return authResponse;
    return apiHandler.fetch(request, runtime, ctx);
  }
};
