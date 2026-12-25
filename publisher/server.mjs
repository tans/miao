import http from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const MAX = 20 * 1024 * 1024;
const MAX_JSON = 30 * 1024 * 1024;
const MIME = {
  html:'text/html', htm:'text/html', css:'text/css', js:'text/javascript', mjs:'text/javascript',
  json:'application/json', md:'text/plain', txt:'text/plain', svg:'image/svg+xml',
  png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif',
  ico:'image/x-icon', avif:'image/avif', woff2:'font/woff2', mp3:'audio/mpeg', mp4:'video/mp4', wasm:'application/wasm'
};
const ext = p => p.split('.').at(-1).toLowerCase();
const slugOK = s => typeof s === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(s);
const pathOK = p => typeof p === 'string' && p.length <= 240 && p.split('/').every(part =>
  part.length > 0 && part.length <= 100 && !part.startsWith('.') && !/[\\\x00-\x1f\x7f:?#%]/.test(part));
const escapeHtml = t => t.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const error = (status, message) => Object.assign(new Error(message), { status });
const page = body => '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>喵</title>' + body + '</html>';

function markdown(value) {
  let code = false;
  let body = '';
  for (const raw of value.split(/\r?\n/)) {
    if (/^```/.test(raw)) { body += code ? '</code></pre>' : '<pre><code>'; code = !code; continue; }
    if (code) { body += escapeHtml(raw) + '\n'; continue; }
    const match = /^(#{1,6})\s+(.+)$/.exec(raw);
    const line = escapeHtml(match ? match[2] : raw);
    if (match) body += '<h'+match[1].length+'>'+line+'</h'+match[1].length+'>';
    else if (raw.startsWith('- ')) body += '<p>• '+line.slice(2)+'</p>';
    else if (raw.trim()) body += '<p>'+line+'</p>';
  }
  if (code) body += '</code></pre>';
  return page('<style>body{max-width:46rem;margin:3rem auto;padding:0 1rem;font:17px/1.65 system-ui}pre{overflow:auto;background:#eee;padding:1rem}</style><main>'+body+'</main>');
}

async function collect(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_JSON) throw error(413, '上传超出大小限制');
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw error(400, '上传格式不正确'); }
}
function send(res, status, value, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {'Content-Type':type, 'X-Content-Type-Options':'nosniff'});
  res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
}
function auth(req, adminKey) {
  const expected = Buffer.from('Basic '+Buffer.from('team:'+adminKey).toString('base64'));
  const input = Buffer.from(req.headers.authorization || '');
  return input.length === expected.length && timingSafeEqual(input, expected);
}

export async function createPublisher({root, adminOrigin, contentOrigin, adminKey, allowAnonymous=false}) {
  const admin = new URL(adminOrigin), content = new URL(contentOrigin);
  if (admin.hostname === content.hostname) throw new Error('管理与作品必须用不同主机名');
  if (!allowAnonymous && (!adminKey || adminKey.length < 16)) throw new Error('管理密码至少 16 个字符');
  root = resolve(root);
  const staging = join(root,'.staging');
  await mkdir(staging,{recursive:true});
  let slots = (await readdir(root,{withFileTypes:true})).filter(x=>x.isDirectory() && slugOK(x.name)).length;
  let windowStart = Date.now(), attempts = 0, collecting = 0;
  const ui = await readFile(new URL('./admin.html', import.meta.url), 'utf8');
  const listen = handler => http.createServer({requestTimeout:30000,headersTimeout:10000},(req,res) => {
    Promise.resolve().then(()=>handler(req,res)).catch(e => {
      if (res.headersSent || res.destroyed) return res.destroy();
      send(res,e.status || 500,{error:e.status ? e.message : '处理失败，请检查服务日志'});
      if (!e.status) console.error(e);
    });
  });
  let delivery;
  const management = listen(async (req,res) => {
    if (delivery && await delivery.manage(req,res)) return;
    res.setHeader('Cache-Control','no-store');
    if (!allowAnonymous && !auth(req,adminKey)) {
      res.setHeader('WWW-Authenticate','Basic realm="MIAO team", charset="UTF-8"');
      return send(res,401,{error:'仅供团队使用'});
    }
    if (req.method==='GET' && (req.url==='/' || (delivery && req.url==='/legacy'))) return send(res,200,ui,'text/html; charset=utf-8');
    if (req.method!=='POST' || req.url!=='/publish') return send(res,404,{error:'入口不存在'});
    if (((!allowAnonymous || req.headers.origin) && req.headers.origin!==admin.origin) || req.headers['content-type']!=='application/json') {
      return send(res,403,{error:'只允许从管理页面发布'});
    }
    if (+req.headers['content-length'] > MAX_JSON) return send(res,413,{error:'上传超出大小限制'});
    if (Date.now()-windowStart >= 60000) {windowStart=Date.now(); attempts=0;}
    if (++attempts>30) return send(res,429,{error:'发布太频繁，请稍后再试'});
    if (slots>=100) return send(res,503,{error:'发布空间已满'});
    if (collecting>=3) return send(res,429,{error:'已有上传在处理，请稍后再试'});
    let data;
    collecting++;
    try { data = await collect(req); } finally { collecting--; }
    const slug = data?.slug || 'miao-'+randomBytes(6).toString('hex');
    if (!slugOK(slug) || !Array.isArray(data?.files) || !data.files.length || data.files.length>300) {
      throw error(400,'请检查作品路径和文件数量（最多 300 个）');
    }
    const files = new Map();
    let size = 0;
    for (const f of data.files) {
      if (!f || !pathOK(f.path) || !Object.hasOwn(MIME,ext(f.path)) || files.has(f.path) ||
          typeof f.base64!=='string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.base64) || f.base64.length%4) {
        throw error(400,'文件名、类型或上传格式不受支持，或有同名文件');
      }
      const bytes = Buffer.from(f.base64,'base64');
      size += bytes.length;
      if (size > MAX) throw error(413,'作品总大小不能超过 20 MB');
      files.set(f.path,bytes);
    }
    for (const name of files.keys()) {
      const parts = name.split('/');
      while (parts.length>1) { parts.pop(); if (files.has(parts.join('/'))) throw error(400,'文件与目录重名'); }
    }
    if (!files.has('index.html')) {
      const md = files.get('index.md') ?? files.get('README.md') ?? (files.size===1 && ext(files.keys().next().value)==='md' ? files.values().next().value : null);
      if (!md) throw error(400,'请在文件夹根目录放 index.html、index.md 或 README.md');
      files.set('index.html',Buffer.from(markdown(md.toString('utf8'))));
    }
    if (slots>=100) return send(res,503,{error:'发布空间已满'});
    slots++;
    let draft, published = false;
    try {
      draft = await mkdtemp(join(staging,'upload-'));
      for (const [name,bytes] of files) {
        const path=join(draft,name);
        await mkdir(dirname(path),{recursive:true});
        await writeFile(path,bytes,{flag:'wx'});
      }
      try { await rename(draft,join(root,slug)); }
      catch(e) { if (['EEXIST','ENOTEMPTY'].includes(e.code)) throw error(409,'这个路径已发布，请换一个'); throw e; }
      published = true;
      send(res,201,{url:new URL('/'+slug+'/',content).href});
    } finally {
      if (!published) slots--;
      if (draft) await rm(draft,{recursive:true,force:true});
    }
  });
  const viewer = listen(async (req,res) => {
    if (!['GET','HEAD'].includes(req.method)) return send(res,405,{error:'只读'});
    const raw=req.url.split('?')[0];
    let decoded;
    try { decoded=decodeURIComponent(raw); } catch { return send(res,400,{error:'路径无效'}); }
    const parts=decoded.slice(1).split('/');
    const slug=parts.shift();
    if (!slugOK(slug)) return send(res,404,{error:'作品不存在'});
    if (!parts.length) {
      res.writeHead(308,{Location:'/'+slug+'/'}); return res.end();
    }
    if (parts.at(-1)==='') parts[parts.length-1]='index.html';
    const name=parts.join('/');
    const type=Object.hasOwn(MIME,ext(name)) ? MIME[ext(name)] : null;
    if (!pathOK(name)||!type) return send(res,404,{error:'文件不存在'});
    const path=join(root,slug,name);
    const info=await stat(path).catch(e=>{if (['ENOENT','ENOTDIR'].includes(e.code)) return null; throw e;});
    if (!info?.isFile()) return send(res,404,{error:'文件不存在'});
    res.writeHead(200,{
      'Content-Type':type+(/^(text\/|application\/json)/.test(type)?'; charset=utf-8':''),
      'Content-Security-Policy':"sandbox allow-scripts; object-src 'none'; base-uri 'none'",
      'Access-Control-Allow-Origin':'*',
      'Referrer-Policy':'no-referrer',
      'Content-Length':info.size,'Cache-Control':'public, max-age=300','X-Content-Type-Options':'nosniff'
    });
    if(req.method==='HEAD') return res.end();
    const stream=createReadStream(path);
    stream.on('error',()=>res.destroy()); stream.pipe(res);
  });
  return {
    management,viewer,
    enableDelivery(service) {
      delivery = service;
      service.attach(management);
      management.once('listening', service.startCleanup);
    }
  };
}

if (import.meta.main) {
  const adminPort=Number(process.env.MIAO_ADMIN_PORT || 7070), contentPort=Number(process.env.MIAO_CONTENT_PORT || 7071);
  const adminOrigin=process.env.MIAO_ADMIN_ORIGIN || 'http://localhost:'+adminPort;
  const contentOrigin=process.env.MIAO_CONTENT_ORIGIN || 'http://127.0.0.1:'+contentPort;
  if (!['http://localhost:'+adminPort,'http://127.0.0.1:'+contentPort].includes(adminOrigin) && !adminOrigin.startsWith('https://')) throw new Error('管理站生产环境必须使用 HTTPS');
  const root = process.env.MIAO_DATA_DIR || './miao-data';
  const v2 = process.env.MIAO_V2 === '1';
  const {management,viewer,enableDelivery}=await createPublisher({root,adminOrigin,contentOrigin,allowAnonymous:process.env.MIAO_ANONYMOUS==='1',adminKey:process.env.MIAO_ADMIN_KEY || (v2 ? randomBytes(32).toString('hex') : undefined)});
  let delivery;
  if (v2) {
    const { createDelivery } = await import('./delivery.mjs');
    const accounts = process.env.MIAO_ACCOUNTS_FILE ? JSON.parse(await readFile(process.env.MIAO_ACCOUNTS_FILE, 'utf8')) : {};
    delivery = await createDelivery({
      root: resolve(root), adminOrigin, accounts,
      oneauthIssuer: process.env.MIAO_ONEAUTH_ISSUER ?? (new URL(adminOrigin).origin === "https://m.minapp.xin" ? "https://oneauth.minapp.xin" : ""),
      operatorKey: process.env.MIAO_OPERATOR_KEY_FILE ?
        (await readFile(process.env.MIAO_OPERATOR_KEY_FILE, 'utf8')).trim() : process.env.MIAO_OPERATOR_KEY,
      pausePublish: process.env.MIAO_PAUSE_PUBLISH === '1',
      pauseClaim: process.env.MIAO_PAUSE_CLAIM === '1',
      accountQuota: process.env.MIAO_ACCOUNT_QUOTA_BYTES === undefined ? undefined : Number(process.env.MIAO_ACCOUNT_QUOTA_BYTES),
      storageQuota: process.env.MIAO_STORAGE_QUOTA_BYTES === undefined ? undefined : Number(process.env.MIAO_STORAGE_QUOTA_BYTES)
    });
    enableDelivery(delivery);
  }
  const host=process.env.MIAO_BIND || '127.0.0.1';
  const close = server => new Promise(done => server.close(done));
  let stopping = false;
  async function stop(error) {
    if (stopping) return;
    stopping = true;
    if (error instanceof Error) {
      console.error(error.message);
      process.exitCode = 1;
    }
    await Promise.all([close(management), close(viewer)]);
    await delivery?.close();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  for (const server of [management, viewer]) server.on('error', stop);
  viewer.listen(contentPort,host,()=>{
    console.log('内容站：'+contentOrigin);
    if (!stopping) management.listen(adminPort,host,()=>console.log('管理站：'+adminOrigin));
  });
}
