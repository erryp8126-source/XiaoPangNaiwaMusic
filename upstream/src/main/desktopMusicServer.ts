import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { dispatchMusicApiRequest } from '../../../netlify/functions/music-api.mts';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 30488;
const MAX_POST_SIZE = 64 * 1024;

type NetworkSettings = { proxy?: string; realIP?: string };

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  devOrigin: string | undefined,
  networkSettings: () => NetworkSettings
) {
  const origin = req.headers.origin;
  const address = `http://${HOST}:${req.socket.localPort}`;
  if (req.headers.host !== new URL(address).host || (origin && origin !== 'null' && origin !== devOrigin)) {
    res.writeHead(403).end();
    return;
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Alger-Token, X-Netease-Cookie');
    res.setHeader('Access-Control-Max-Age', '600');
    res.writeHead(204).end();
    return;
  }
  if (req.headers['x-alger-token'] !== token) {
    res.writeHead(401).end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  const url = new URL(req.url || '/', address);
  if (url.origin !== address) {
    res.writeHead(400).end();
    return;
  }

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (url.pathname === '/health') {
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  const headers = new Headers();
  for (const key of ['content-type', 'x-netease-cookie']) {
    const value = req.headers[key];
    if (typeof value === 'string') headers.set(key, value);
  }
  const chunks: Buffer[] = [];
  if (req.method === 'POST') {
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_POST_SIZE) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
  }

  const request = new Request(url, {
    method: req.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined
  });
  const result = await dispatchMusicApiRequest(request, url.pathname, {}, networkSettings());
  res.writeHead(result.status).end(await result.text());
}

export async function listenForMusicRequests(
  port: number,
  networkSettings: () => NetworkSettings,
  devOrigin?: string
) {
  const token = randomBytes(32).toString('hex');
  const server = createServer((req, res) => {
    handleRequest(req, res, token, devOrigin, networkSettings).catch(() => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 502, msg: '音乐服务暂时不可用' }));
    });
  });
  const preferred = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT;
  try {
    server.listen(preferred, HOST);
    await once(server, 'listening');
  } catch (error) {
    if (!['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
    // Ask the OS to reserve an available port atomically if the configured port is occupied.
    server.listen(0, HOST);
    await once(server, 'listening');
  }
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw new Error('无法获取本地音乐服务端口');
  return { server, baseURL: `http://${HOST}:${bound.port}`, token };
}
