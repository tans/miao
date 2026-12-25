import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const secret = (await readFile(process.env.MIAO_HOOK_SECRET_FILE, 'utf8')).trim();
if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid webhook secret');
const state = process.env.MIAO_HOOK_STATE ?? '/data/hook/miao/inbox';
const port = Number(process.env.MIAO_HOOK_PORT ?? 17672);
const maximum = 25 * 1024 ** 2;
const repository = 'tans/miao';
const repositoryId = 1341478208;

async function enqueue() {
  let marker;
  try { marker = await open(join(state, 'pending'), 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') return;
    throw error;
  }
  try { await marker.sync(); }
  finally { await marker.close(); }
  const inbox = await open(state, 'r');
  try { await inbox.sync(); }
  finally { await inbox.close(); }
}

async function receive(req, res) {
  const reply = status => res.writeHead(status, { 'Cache-Control': 'no-store' }).end();
  if (req.url !== '/hooks/miao') return reply(404);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return reply(405);
  }
  const signature = /^sha256=([a-f0-9]{64})$/.exec(req.headers['x-hub-signature-256'] ?? '');
  if (!signature) return reply(401);
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return reply(415);
  if (Number(req.headers['content-length']) > maximum) return reply(413);

  const hmac = createHmac('sha256', secret);
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maximum) {
      req.resume();
      return reply(413);
    }
    hmac.update(chunk);
    chunks.push(chunk);
  }
  if (!timingSafeEqual(hmac.digest(), Buffer.from(signature[1], 'hex'))) return reply(401);
  let payload;
  try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return reply(400); }
  if (payload?.repository?.id !== repositoryId || payload.repository.full_name !== repository) return reply(403);
  if (req.headers['x-github-event'] !== 'push' || payload.ref !== 'refs/heads/main' || payload.deleted === true) return reply(204);
  if (typeof payload.after !== 'string' || !/^[a-f0-9]{40}$/.test(payload.after) || /^0+$/.test(payload.after)) return reply(400);

  await enqueue();
  return reply(202);
}

createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, (req, res) => {
  receive(req, res).catch(error => {
    if (res.destroyed) return;
    console.error('Webhook request failed', error.code ?? error.name);
    if (res.headersSent) res.destroy();
    else res.writeHead(503, { 'Cache-Control': 'no-store', 'Retry-After': '10' }).end();
  });
}).listen(port, '127.0.0.1');
