import { createServer } from 'node:http';
import { env as bindings } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';

globalThis.__KCH_RUNTIME__ = bindings;

const { createApp } = await import('./server/app.js');
const app = createApp();
const apiServer = createServer(app);
export default httpServerHandler(apiServer);
