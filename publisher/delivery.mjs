import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import { releaseInfo } from './release.mjs';
import { createOneAuth, identitySpace } from './oneauth.mjs';
import { personalInfo, revealPersonal, personalSpace, legacySpace, issuePersonal, revokePersonal, linkLegacySpace, renamePersonalSpace } from './account-credentials.mjs';
import { join, posix } from 'node:path';
import { checkFiles, encodePath, ext, image, markdown, MiB, problem, renderMarkdown, rootAsset, routeStatic, types, validPath } from './files.mjs';
import { now, offline, openStore, occupying, quota, random } from './store.mjs';

const expiresIn = 30 * 60_000;
const accountAge = 12 * 60 * 60;
const idPattern = /^w-[a-f0-9]{24}$/;
const slugPattern = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
const reserved = new Set(['guest', 'api', 'login', 'logout', 'publish', 'apps', 'assets', 'admin', 'docs', 'v1', 'p', 'www', 'report', 'legacy', 'version', 'auth']);
const localhost = new Set(['localhost', '127.0.0.1']);
const digest = value => createHash('sha256').update(value).digest('hex');
const equalHash = (hash, value) => typeof hash === 'string' && typeof value === 'string' && value.length <= 256 &&
  timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(digest(value), 'hex'));
const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const page = (title, content) => '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
  escape(title) + '</title>' + content + '</html>';
const denied = () => problem(404, 'NOT_FOUND', '找不到该作品或没有访问权限');
const loginRequired = () => problem(401, 'LOGIN_REQUIRED', '请重新登录');
const stateError = message => problem(409, 'INVALID_STATE', message);
const readMethods = new Set(['GET', 'HEAD']);
const statuses = {
  offline: '作品已下架', deleting: '作品正在清理', deleted: '作品已删除', blocked: '作品已隔离'
};

function reply(res, status, data, type = 'application/json; charset=utf-8') {
  res.setHeader('Content-Type', type);
  res.writeHead(status);
  res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
}

function routeURL(req) {
  const raw = req.url ?? '';
  if (!raw.startsWith('/') || raw.startsWith('//') || /[\\#]/.test(raw)) {
    throw problem(400, 'INVALID_PATH', '请求路径无效');
  }
  const split = raw.indexOf('?');
  const pathname = split < 0 ? raw : raw.slice(0, split);
  const search = split < 0 ? '' : raw.slice(split);
  const segments = pathname.slice(1).split('/').map(segment => {
    let part;
    try { part = decodeURIComponent(segment); }
    catch { throw problem(400, 'INVALID_PATH', '地址编码无效'); }
    if (part === '.' || part === '..' || /[\/\\\u0000-\u001f\u007f]/u.test(part)) {
      throw problem(400, 'INVALID_PATH', '请求路径无效');
    }
    return part;
  });
  return { pathname, search, segments, params: new URLSearchParams(search) };
}

async function json(req, max = 8192) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw problem(415, 'INVALID_FORMAT', '请求应使用 JSON');
  }
  if (Number(req.headers['content-length']) > max) throw problem(413, 'LIMIT_EXCEEDED', '请求大小超限');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) {
      req.resume();
      throw problem(413, 'LIMIT_EXCEEDED', '请求大小超限');
    }
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw problem(400, 'INVALID_FORMAT', '请求 JSON 无效'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem(400, 'INVALID_FORMAT', '请求 JSON 无效');
  return body;
}

function parseSlug(value) {
  const result = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!slugPattern.test(result)) throw problem(400, 'INVALID_PATH', '路径须为 3–48 个小写字母、数字或中间连字符');
  return result;
}

function pathTaken(state, space, slug) {
  return Object.hasOwn(state.paths, '/' + space + '/' + slug);
}

function availableSlug(state, space, slug) {
  const base = slug.slice(0, 42).replace(/-+$/, '');
  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = base + '-' + suffix;
    if (!pathTaken(state, space, candidate)) return candidate;
  }
  return 'miao-' + random(8);
}

function guardedPath(state, space, slug, suffix = false) {
  if (!pathTaken(state, space, slug)) return slug;
  const suggested = availableSlug(state, space, slug);
  if (suffix) return suggested;
  throw problem(409, 'PATH_TAKEN', '这个路径已被使用，原作品未改变', { suggested });
}

function idempotency(req) {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[\w-]{8,128}$/.test(key)) {
    throw problem(400, 'INVALID_KEY', '请提供 8–128 个字符的 Idempotency-Key');
  }
  return key;
}

function checkReplay(previous, key, parameters) {
  if (previous?.key !== key) return false;
  if (previous.parameters !== parameters) throw problem(409, 'KEY_REUSED', '此请求键已用于其他参数');
  return true;
}

function entryAt(work, name) {
  if (!name) return work.entry;
  if (work.files.some(file => file.path === name)) return name;
  const directory = name.replace(/\/$/, '') + '/';
  return ['index.html', 'index.htm'].map(entry => directory + entry).find(path => work.files.some(file => file.path === path));
}

function bearer(req) {
  return /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1];
}

export async function createDelivery({ root, adminOrigin, accounts = {}, operatorKey,
  accountQuota = 500 * MiB, storageQuota = 5 * 1024 * MiB, pausePublish = false, pauseClaim = false, oneauthIssuer = '', oneauthFetch = fetch }) {
  const admin = new URL(adminOrigin);
  const local = localhost.has(admin.hostname);
  if (!local && admin.protocol !== 'https:') {
    throw new Error('发布器须使用 HTTPS');
  }
  const oneauth = oneauthIssuer ? createOneAuth({issuer: oneauthIssuer, adminOrigin: admin.origin, fetcher: oneauthFetch}) : null;
  const contentPath = id => '/_content/' + id;
  const contentURL = (id, path = '') => new URL(contentPath(id) + '/' + encodePath(path), admin);
  const tokens = new Map();
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) throw new Error('账号配置应为 JSON 对象');
  for (const [space, token] of Object.entries(accounts)) {
    if (!slugPattern.test(space) || reserved.has(space) || typeof token !== 'string' || !/^miao_account_[a-f0-9]{64}$/.test(token)) {
      throw new Error('账号配置包含无效空间名或访问令牌');
    }
    const hash = digest(token);
    if (tokens.has(hash)) throw new Error('每个账号须使用独立访问令牌');
    tokens.set(hash, space);
  }
  if (operatorKey && !/^miao_operator_[a-f0-9]{64}$/.test(operatorKey)) throw new Error('运营令牌格式无效');
  if (![accountQuota, storageQuota].every(limit => Number.isSafeInteger(limit) && limit > 0)) throw new Error('存储额度配置无效');

  const resources = new Map(await Promise.all(['delivery.html', 'delivery-ui.mjs', 'delivery.css', 'daisyui.css', 'frame.js'].map(async filename =>
    ['/delivery/' + filename, await readFile(new URL(filename, import.meta.url), 'utf8')])));
  const revision = await readFile(new URL('./REVISION', import.meta.url), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  const {version, commit, versionLabel} = releaseInfo(JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')).version, revision);
  const template = resources.get('/delivery/delivery.html').replace('<!-- MIAO_RELEASE -->', versionLabel)
    .replace('<!-- ONEAUTH_STATE -->', oneauth ? 'data-oneauth="enabled"' : 'data-oneauth="disabled"');
  const store = await openStore(root);
  const cookie = local ? 'miao_session' : '__Host-miao_session';
  const loginCookie = local ? 'miao_oneauth' : '__Host-miao_oneauth';
  const loginCookieHeader = (value, age) => loginCookie + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + age + (local ? '' : '; Secure');
  const cookieValue = (req, name) => req.headers.cookie?.split(';').map(pair => pair.trim()).find(pair => pair.startsWith(name + '='))?.slice(name.length + 1);
  const cookieHeader = (value, age) => cookie + '=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + age + (local ? '' : '; Secure');
  const sessionId = req => req.headers.cookie?.split(';').map(pair => pair.trim()).find(pair => pair.startsWith(cookie + '='))?.slice(cookie.length + 1);
  const sessionDigest = req => {
    const id = sessionId(req);
    return typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) ? digest(id) : null;
  };
  function lookupSession(req) {
    const key = sessionDigest(req);
    const record = key && store.state.oneauthSessions?.[key];
    return oneauth && record?.issuer === oneauth.issuer && record.expires > Date.now() &&
      store.state.oneauthIdentities?.[record.identity] ? record : undefined;
  }
  function pruneSessions(state) {
    let changed = false;
    for (const [key, record] of Object.entries(state.oneauthSessions ?? {})) {
      if (record.expires <= Date.now() || record.issuer !== oneauth?.issuer || !state.oneauthIdentities?.[record.identity]) {
        delete state.oneauthSessions[key]; changed = true;
      }
    }
    return changed;
  }
  function account(req) {
    const token = bearer(req);
    if (token?.startsWith('miao_account_')) return personalSpace(store.state,token) ?? legacySpace(store.state,token,tokens);
    const session = lookupSession(req);
    return session?.expires > Date.now() ? (session.identity ? store.state.oneauthIdentities?.[session.identity] : session.space) : undefined;
  }
  function sessionEmail(req) {
    const record = lookupSession(req);
    return record?.expires > Date.now() ? record.email ?? null : null;
  }
  function personalSession(req, mutate = false) {
    const record = lookupSession(req);
    if(bearer(req)||!record?.identity||record.expires<=Date.now())throw loginRequired();
    if(mutate&&req.headers.origin!==admin.origin)throw problem(403,'ORIGIN_DENIED','请求来源无效');
    const space=store.state.oneauthIdentities?.[record.identity];
    if(!space)throw loginRequired();
    return {identity:record.identity,space,email:record.email};
  }
  function credentialProblem(error) {
    const messages={SPACE_CHANGED:'当前账号空间已切换，请刷新后操作',LEGACY_DENIED:'旧空间凭证或空间名不正确，或已被认领',SPACE_TAKEN:'旧空间已绑定，不能重复绑定',SPACE_NOT_EMPTY:'当前新空间已有作品或 API Token，不能自动合并',TOKEN_EXISTS:'已存在有效 Token，请确认重新生成',TOKEN_NOT_RECOVERABLE:'旧 Token 无法重新查看，请在需要时重新生成'};
    if(messages[error.message])return problem(error.message==='LEGACY_DENIED'?403:409,error.message,messages[error.message]);
    return error;
  }
  function getAccount(req) {
    const space = account(req);
    if (!space) throw loginRequired();
    return space;
  }
  const getGuestToken = req => req.headers['x-guest-token'] ??
    (bearer(req)?.startsWith('miao_guest_') ? bearer(req) : undefined);
  function authorize(req, work) {
    if (work?.space === 'guest' && equalHash(work.guestHash, getGuestToken(req))) return;
    if (work && work.space !== 'guest' && account(req) === work.space) return;
    if (work?.space !== 'guest' && bearer(req)?.startsWith('miao_account_') && !account(req)) throw loginRequired();
    throw denied();
  }

  function describe(work, detail = false) {
    return {
      id: work.id, status: work.status === 'published' && !work.checked ? 'publishing' : work.status,
      space: work.space, path: work.path ?? null, url: work.path ? new URL(work.path, admin).href : null,
      title: work.title, entry: work.entry, files: work.files.length, bytes: occupying(work) ? work.bytes : 0,
      created_at: work.createdAt, expires_at: work.expiresAt, published_at: work.publishedAt,
      previous_url: work.previous ? new URL(work.previous, admin).href : undefined,
      checks: { entry: work.checked ? 'passed' : work.status === 'blocked' ? 'failed' : 'pending', interaction: 'not_tested' },
      ...(detail ? { manifest: work.files } : {})
    };
  }

  let managementServer;
  function attach(management) { managementServer = management; }
  async function verify(work) {
    function probe(server, endpoint, accept) {
      const listener = server?.address();
      if (!listener || typeof listener !== 'object') return false;
      return new Promise(resolve => {
        const request = http.request({
          hostname: listener.address === '::' ? '::1' : listener.address === '0.0.0.0' ? '127.0.0.1' : listener.address,
          port: listener.port, path: endpoint.pathname, method: 'HEAD',
          headers: { Host: endpoint.host }
        }, response => {
          response.resume();
          resolve(accept(response));
        });
        request.setTimeout(5000, () => request.destroy());
        request.on('error', () => resolve(false));
        request.end();
      });
    }
    const [file, share] = await Promise.all([
      probe(managementServer, contentURL(work.id, work.entry),
        response => response.statusCode === 200 && response.headers['x-miao-work'] === work.id),
      probe(managementServer, new URL(work.path, admin),
        response => response.statusCode === 200 && response.headers['x-miao-work'] === work.id)
    ]);
    return file && share;
  }

  async function finishPublishing(work, state, save) {
    work.checked = await verify(work);
    if (!work.checked) work.status = 'blocked';
    work.publish.result = describe(work);
    await save(state);
    return work.publish.result;
  }

  const rate = new Map();
  function throttle(key, limit, interval = 60_000) {
    const at = Date.now();
    const current = rate.get(key);
    if (!current || current.expires <= at) { rate.set(key, { count: 1, expires: at + interval }); return; }
    if (current.count >= limit) {
      throw problem(429, 'RATE_LIMITED', '请求过于频繁，请稍后再试', { retry_after: Math.ceil((current.expires - at) / 1000) });
    }
    current.count++;
  }
  let collecting = 0;
  const stats = new Map();
  function observe(key, started) {
    const metric = stats.get(key) ?? { count: 0, total_ms: 0, max_ms: 0 };
    const duration = Date.now() - started;
    metric.count++;
    metric.total_ms += duration;
    metric.max_ms = Math.max(metric.max_ms, duration);
    stats.set(key, metric);
  }
  const opened = new Set();
  const seen = new Map();

  async function cleanup() {
    oneauth?.cleanup();
    for (const [key, record] of rate) if (record.expires <= Date.now()) rate.delete(key);
    for (const [id, expiry] of seen) if (expiry <= Date.now()) seen.delete(id);
    await store.run(async (state, save) => {
      if (pruneSessions(state)) await save(state);
      for (const work of Object.values(state.works)) {
        if (work.status === 'staged' && Date.parse(work.expiresAt) <= Date.now()) {
          await store.remove(work.id);
          work.status = 'expired';
          await save(state);
        } else if (work.status === 'expired' && Date.parse(work.expiresAt ?? work.createdAt) < Date.now() - 24 * 60 * 60_000) {
          delete state.works[work.id];
          await save(state);
        } else if (work.status === 'deleting') {
          await finishDeletion(work, state, save);
        } else if (managementServer?.listening && work.status === 'published' && !work.checked) {
          await finishPublishing(work, state, save);
        }
      }
    });
  }

  const timer = setInterval(() => cleanup().catch(error => console.error('发布目录维护失败', error.code ?? error.name)), 60_000).unref();
  let startup;
  function startCleanup() {
    startup = setTimeout(() => cleanup().catch(error => console.error('发布目录恢复失败', error.code ?? error.name)), 100).unref();
  }
  async function close() { clearTimeout(startup); clearInterval(timer); await store.close(); }

  async function upload(req) {
    throttle('uploads', 30);
    if (collecting >= 3) throw problem(429, 'RATE_LIMITED', '上传正在处理，请稍后重试', { retry_after: 2 });
    let data, checked;
    collecting++;
    try {
      data = await json(req, 70 * MiB);
      checked = checkFiles(data.files, data.entry);
    } finally { collecting--; }
    const space = data.space === 'mine' ? getAccount(req) : data.space === 'guest' ? 'guest' : null;
    if (!space) throw problem(400, 'INVALID_SPACE', '请选择 guest 或 mine');
    if (data.expected_space !== undefined && data.expected_space !== space) throw problem(409, 'SPACE_CHANGED', '当前空间已切换，请重新确认');
    const id = 'w-' + random(12);
    const guestToken = space === 'guest' ? 'miao_guest_' + random() : undefined;
    const work = {
      id, space, status: 'staged', guestHash: guestToken && digest(guestToken),
      entry: checked.entry, bytes: checked.bytes, files: [...checked.files].map(([path, value]) => ({ path, bytes: value.length })),
      title: typeof data.title === 'string' && data.title.trim() ? data.title.trim().slice(0, 160) : posix.basename(checked.entry),
      channel: data.channel === 'web' || data.channel === 'cli' ? data.channel : 'api',
      createdAt: now(), expiresAt: new Date(Date.now() + expiresIn).toISOString()
    };
    await store.run(async (state, save) => {
      if (space !== 'guest' && getAccount(req) !== space) throw problem(409, 'SPACE_CHANGED', '当前空间已切换，请重新确认');
      const works = Object.values(state.works).filter(occupying);
      if (works.length >= 1000 || works.reduce((total, other) => total + other.bytes, 0) + work.bytes > storageQuota) {
        throw problem(503, 'PUBLISH_UNAVAILABLE', '发布空间暂满');
      }
      quota(state, space, work.bytes, space === 'guest' ? storageQuota : accountQuota, space === 'guest' ? 500 : 100);
      await store.write(id, checked.files);
      state.works[id] = work;
      try { await save(state); }
      catch (error) {
        if (!Object.hasOwn(store.state.works, id)) await store.remove(id);
        throw error;
      }
    });
    return { ...describe(work, true), guest_token: guestToken };
  }

  async function publish(req, id) {
    const key = idempotency(req);
    const data = await json(req);
    const requestedSlug = data.path === undefined ? '' : parseSlug(data.path);
    const mode = data.on_conflict ?? 'fail';
    if (!['fail', 'suffix'].includes(mode)) throw problem(400, 'INVALID_PATH', '路径冲突处理方式无效');
    const parameters = JSON.stringify([requestedSlug, mode]);
    return store.run(async (state, save) => {
      const work = state.works[id];
      if (!work) throw denied();
      authorize(req, work);
      if (checkReplay(work.publish, key, parameters)) {
        return work.publish.result ?? finishPublishing(work, state, save);
      }
      if (work.status === 'expired' || (work.status === 'staged' && Date.parse(work.expiresAt) <= Date.now())) {
        throw problem(410, 'UPLOAD_EXPIRED', '暂存已过期，请重新上传');
      }
      if (work.status !== 'staged') throw stateError('作品已经提交');
      const slug = guardedPath(state, work.space, requestedSlug || 'miao-' + random(6), mode === 'suffix');
      // Check the immutable entry before claiming a path. A failed check here
      // does not bind any public URL.
      const entry = await stat(join(store.directory(id), work.entry)).catch(() => null);
      if (!entry?.isFile() || entry.size !== work.files.find(file => file.path === work.entry).bytes) {
        throw problem(503, 'PUBLISH_UNAVAILABLE', '暂存入口不可读，请重新上传');
      }
      work.path = '/' + work.space + '/' + slug;
      work.status = 'published';
      work.publishedAt = now();
      work.expiresAt = undefined;
      work.publish = { key, parameters };
      state.paths[work.path] = id;
      await save(state);
      return finishPublishing(work, state, save);
    });
  }

  async function claim(req, id) {
    const key = idempotency(req);
    const data = await json(req);
    const path = data.path === undefined ? '' : parseSlug(data.path);
    const token = getGuestToken(req);
    const parameters = JSON.stringify([path, digest(typeof token === 'string' ? token : '')]);
    return store.run(async (state, save) => {
      const space = getAccount(req);
      const work = state.works[id];
      if (!work) throw denied();
      if (work.space === space && checkReplay(work.claim, key, parameters)) return work.claim.result;
      if (data.expected_space !== space) throw problem(409, 'SPACE_CHANGED', '当前空间已切换，请重新确认');
      if (work.space !== 'guest') {
        if (work.previous && /^miao_guest_[a-f0-9]{64}$/.test(token ?? '')) throw problem(409, 'ALREADY_CLAIMED', '该游客作品已经领取');
        throw denied();
      }
      if (!equalHash(work.guestHash, token)) throw denied();
      if (work.status !== 'published' || !work.checked) throw stateError('仅在线游客作品可领取');
      const slug = guardedPath(state, space, path || work.path.split('/').at(-1));
      quota(state, space, work.bytes, accountQuota, 100);
      work.previous = work.path;
      work.path = '/' + space + '/' + slug;
      work.space = space;
      delete work.guestHash;
      state.paths[work.path] = id;
      const result = { ...describe(work), redirect_status: 302, guest_token_revoked: true };
      work.claim = { key, parameters, result };
      await save(state);
      return result;
    });
  }

  async function finishDeletion(work, state, save) {
    await store.remove(work.id);
    work.status = work.path ? 'deleted' : 'expired';
    await save(state);
    return describe(work);
  }

  async function changeStatus(req, id, action) {
    return store.run(async (state, save) => {
      const work = state.works[id];
      authorize(req, work);
      if (action === 'unpublish') {
        if (offline(work)) return describe(work);
        if (work.status !== 'published' || !work.checked) throw stateError('作品尚未发布完成');
        work.status = 'offline';
        await save(state);
        return describe(work);
      }
      if (['deleted', 'expired'].includes(work.status)) return describe(work);
      if (!['staged', 'offline', 'blocked', 'deleting'].includes(work.status)) throw stateError('删除前请先下架');
      work.status = 'deleting';
      await save(state);
      return finishDeletion(work, state, save);
    });
  }

  function reportTarget(link) {
    let target;
    try { target = new URL(link); } catch { throw denied(); }
    if (target.origin !== admin.origin) throw denied();
    const [, space, slug] = target.pathname.split('/');
    const match = space === '_content' ? slug : '';
    const current = '/' + space + '/' + slug;
    const id = idPattern.test(match) ? match : store.state.paths[current];
    if (!id || !Object.hasOwn(store.state.works, id)) throw denied();
    return id;
  }

  async function api(req, res, route) {
    const { segments: parts, params, pathname } = route;
    const method = req.method;
    if (req.headers.origin && req.headers.origin !== admin.origin) throw problem(403, 'ORIGIN_DENIED', '请求来源无效');
    if (!readMethods.has(method) && !req.headers.origin && sessionId(req) && !bearer(req)) {
      throw problem(403, 'ORIGIN_DENIED', '账号会话请求缺少来源');
    }
    if (pathname === '/v1/session') {
      if (method === 'GET') return reply(res, 200, { space: account(req) ?? null, email: sessionEmail(req) });
      if (method === 'POST') throw problem(405, 'ONEAUTH_REQUIRED', '网页登录请使用 OneAuth');
      if (method === 'DELETE') {
        const key = sessionDigest(req);
        if (key) await store.run(async(state,save)=>{
          if (Object.hasOwn(state.oneauthSessions??{},key)) { delete state.oneauthSessions[key]; await save(state); }
        });
        res.setHeader('Set-Cookie', cookieHeader('', 0));
        return reply(res, 200, { space: null });
      }
    }
    if (pathname === '/v1/me/token/reveal' && method === 'POST') {
      const personal=personalSession(req,true);
      const data=await json(req);
      if(data.expected_space!==personal.space)throw problem(409,'SPACE_CHANGED','当前账号空间已切换，请刷新');
      throttle('personal-token-reveal',60);
      try{return reply(res,200,{token:revealPersonal(store,personal.identity,personal.space)});}
      catch(error){throw credentialProblem(error);}
    }
    if (pathname === '/v1/me/token') {
      const personal=personalSession(req,!readMethods.has(method));
      try {
        if(method==='GET')return reply(res,200,personalInfo(store.state,personal.identity,personal.space));
        if(method==='POST'||method==='DELETE'){
          const data=await json(req);
          const automatic=method==='POST'&&data.default===true;
          throttle(automatic?'default-token:'+personal.identity:'personal-credentials',60);
          if(data.expected_space!==personal.space)throw problem(409,'SPACE_CHANGED','当前账号空间已切换，请刷新');
          if(method==='POST'){
            const info=await issuePersonal(store,personal.identity,personal.space,{replace:data.replace===true,automatic});
            return reply(res,info.token?201:200,info);
          }
          return reply(res,200,await revokePersonal(store,personal.identity,personal.space));
        }
      } catch(error){throw credentialProblem(error);}
    }
    if (pathname === '/v1/me/space' && method === 'PATCH') {
      const personal = personalSession(req, true);
      throttle('personal-space', 60);
      const data = await json(req);
      if (data.expected_space !== personal.space) throw problem(409, 'SPACE_CHANGED', '当前空间已切换，请刷新后操作');
      const requested = typeof data.space === 'string' ? data.space.trim().toLowerCase() : '';
      const target = requested===personal.space ? personal.space : parseSlug(requested.startsWith('u-') ? requested : 'u-'+requested);
      if (target !== personal.space && (reserved.has(target) || ['works', 'agent'].includes(target))) {
        throw problem(409, 'SPACE_TAKEN', '这个空间名由系统保留');
      }
      try {
        const result = await renamePersonalSpace(store, { ...personal, target, legacySpaces: [...tokens.values()], origin: admin.origin });
        return reply(res, 200, { ...result, email: personal.email });
      } catch (error) {
        if (error.message === 'SPACE_TAKEN') throw problem(409, 'SPACE_TAKEN', '这个空间名已被占用，请换一个名称');
        throw credentialProblem(error);
      }
    }
    if (pathname === '/v1/me/link-legacy' && method==='POST') {
      const personal=personalSession(req,true);throttle('personal-credentials',60);
      const data=await json(req);
      if(data.expected_space!==personal.space||data.confirm!==true)throw problem(409,'SPACE_CHANGED','请确认当前和目标空间');
      try {
        const result=await linkLegacySpace(store,{identity:personal.identity,space:personal.space,target:data.space,token:data.token,legacyTokens:tokens});
        return reply(res,200,{...result,email:personal.email});
      } catch(error){throw credentialProblem(error);}
    }
    if (method === 'GET' && parts.length === 3 && parts[1] === 'paths') {
      const slug = parseSlug(parts[2]);
      const requested = params.get('space') ?? 'guest';
      if (!['guest', 'mine'].includes(requested)) throw problem(400, 'INVALID_SPACE', '请选择 guest 或 mine');
      const space = requested === 'mine' ? getAccount(req) : 'guest';
      const exists = pathTaken(store.state, space, slug);
      return reply(res, 200, { path: '/' + space + '/' + slug, available: !exists, suggested: exists ? availableSlug(store.state, space, slug) : undefined });
    }
    if (method === 'POST' && pathname === '/v1/uploads') {
      if (pausePublish) throw problem(503, 'PUBLISH_UNAVAILABLE', '新发布暂时暂停');
      return reply(res, 201, await upload(req));
    }
    if (method === 'GET' && pathname === '/v1/me/works') {
      const space = getAccount(req);
      const includeStaged=params.get('include_staged')==='1';
      const all = Object.values(store.state.works).filter(work=>work.space===space && (work.path || (includeStaged && work.status==='staged' && Date.parse(work.expiresAt)>Date.now()))).reverse();
      const offset = Math.max(0, Number(params.get('offset')) || 0);
      return reply(res, 200, {
        works: all.slice(offset, offset + 100).map(work => describe(work,true)),
        total: all.length, next_offset: offset + 100 < all.length ? offset + 100 : null,
        bytes: all.reduce((total, work) => total + (occupying(work) ? work.bytes : 0), 0), quota: accountQuota
      });
    }
    if (parts[1] === 'works' && idPattern.test(parts[2] ?? '')) {
      const id = parts[2];
      if (method === 'GET' && parts.length === 3) {
        const work = store.state.works[id];
        authorize(req, work);
        if (work.status === 'expired' || (work.status === 'staged' && Date.parse(work.expiresAt) <= Date.now())) {
          throw problem(410, 'UPLOAD_EXPIRED', '暂存已过期，请重新上传');
        }
        return reply(res, 200, describe(work, true));
      }
      if (method === 'DELETE' && parts.length === 3) return reply(res, 200, await changeStatus(req, id, 'delete'));
      if (method === 'POST' && parts.length === 4) {
        if (parts[3] === 'publish') {
          if (pausePublish) throw problem(503, 'PUBLISH_UNAVAILABLE', '新发布暂时暂停');
          const result = await publish(req, id);
          if (result.status !== 'published') throw problem(503, 'PUBLISH_UNAVAILABLE', '入口核验失败，作品已隔离', { id });
          return reply(res, 200, result);
        }
        if (parts[3] === 'claim') {
          if (pauseClaim) throw problem(503, 'PUBLISH_UNAVAILABLE', '领取暂时暂停');
          return reply(res, 200, await claim(req, id));
        }
        if (parts[3] === 'unpublish') return reply(res, 200, await changeStatus(req, id, 'unpublish'));
      }
    }
    if (pathname === '/v1/reports' && method === 'POST') {
      throttle('reports', 20);
      const data = await json(req);
      const id = reportTarget(data.url);
      const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
      if (!reason || reason.length > 1000) throw problem(400, 'INVALID_REPORT', '请填写 1–1000 字的举报原因');
      const report = { id: 'r-' + random(8), work_id: id, reason, created_at: now() };
      await store.run(async (state, save) => {
        if (state.reports.length >= 2000) throw problem(503, 'PUBLISH_UNAVAILABLE', '举报暂满，请联系运营');
        state.reports.push(report);
        await save(state);
      });
      return reply(res, 201, { id: report.id });
    }
    if (parts[1] === 'operator' && operatorKey && equalHash(digest(operatorKey), bearer(req))) {
      if (method === 'GET' && pathname === '/v1/operator/reports') return reply(res, 200, { reports: store.state.reports });
      if (method === 'GET' && pathname === '/v1/operator/metrics') return reply(res, 200, { requests: Object.fromEntries(stats), opened: opened.size });
      if (method === 'POST' && parts.length === 4 && parts[2] === 'review') {
        const data = await json(req);
        if (!['block', 'dismiss', 'restore'].includes(data.action) || typeof data.reason !== 'string' || !data.reason.trim() || data.reason.length > 1000) {
          throw problem(400, 'INVALID_REPORT', '请提供复核动作和原因');
        }
        const result = await store.run(async (state, save) => {
          const report = state.reports.find(row => row.id === parts[3]);
          if (!report) throw denied();
          const work = state.works[report.work_id];
          if (data.action === 'block') {
            if (work.status !== 'published' && work.status !== 'blocked') throw stateError('只能隔离已发布作品');
            work.status = 'blocked';
            work.operationalBlock = true;
          } else if (data.action === 'restore') {
            if (!work.operationalBlock || work.status !== 'blocked' || !work.checked) throw stateError('作品无法恢复');
            work.status = 'published';
            delete work.operationalBlock;
          }
          report.review = { action: data.action, reason: data.reason.trim(), at: now() };
          await save(state);
          return report;
        });
        return reply(res, 200, result);
      }
    }
    throw denied();
  }

  function setSecurity(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
  }

  async function manage(req, res) {
    const raw = req.url?.split('?')[0] ?? '';
    if (raw === '/publish') return false;
    setSecurity(res);
    try {
      const route = routeURL(req);
      const { segments: parts, search, pathname } = route;
      if (parts[0] === '_content') {
        await view(req, res, route);
        return true;
      }
      if (parts[0] === 'v1') {
        const started = Date.now();
        const action = parts[1] === 'works' ? (['publish', 'claim', 'unpublish'].includes(parts[3]) ? parts[3] : 'work') :
          ['session', 'paths', 'uploads', 'me', 'reports', 'operator'].includes(parts[1]) ? parts[1] : 'other';
        res.once('finish', () => observe(action + ':' + res.statusCode, started));
        await api(req, res, route);
        return true;
      }
      if (!readMethods.has(req.method)) throw problem(405, 'READ_ONLY', '该地址只读');
      if (pathname === '/auth/oneauth/start' && oneauth && req.method === 'GET') {
        throttle('logins', 60);
        const {state, location} = oneauth.begin(route.params.get('return_to'));
        res.writeHead(303, {Location: location, 'Set-Cookie': loginCookieHeader(state, 600)}); res.end(); return true;
      }
      if (pathname === '/auth/oneauth/callback' && oneauth && req.method === 'GET') {
        // Callback data must never reach content URLs, error pages or the local session URL.
        try {
          throttle('logins', 60);
          const states=route.params.getAll('state'), assertions=route.params.getAll('token');
          if(states.length!==1||assertions.length!==1)throw Error('invalid callback');
          const result=await oneauth.complete({state:states[0],cookie:cookieValue(req,loginCookie),token:assertions[0]});
          await identitySpace(store,result.identity,[...tokens.values()]);
          const id=random(),prior=sessionDigest(req);
          await store.run(async(state,save)=>{
            state.oneauthSessions??={};
            pruneSessions(state);
            if(prior)delete state.oneauthSessions[prior];
            if(Object.keys(state.oneauthSessions).length>=5000)throw Error('sessions full');
            state.oneauthSessions[digest(id)]={email:result.email,identity:result.identity,issuer:oneauth.issuer,expires:Date.now()+accountAge*1000};
            await save(state);
          });
          res.writeHead(303,{Location:result.returnTo,'Set-Cookie':[cookieHeader(id,accountAge),loginCookieHeader('',0)]});res.end();return true;
        } catch {
          res.writeHead(303,{Location:'/works?login_error=oneauth','Set-Cookie':loginCookieHeader('',0)});res.end();return true;
        }
      }
      if (pathname.startsWith('/auth/oneauth/')) throw denied();
      if (pathname === '/version') {
        reply(res, 200, { version, commit });
        return true;
      }
      if (pathname === '/space') { res.writeHead(302,{Location:'/settings'});res.end();return true; }
      if (['/', '/works', '/settings', '/report', '/agent'].includes(pathname)) {
        const analyticsConnect = admin.hostname === 'miao.minapp.xin' && pathname === '/' ? "; connect-src 'self' https://umami.minapp.xin" : "";
        res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'" + analyticsConnect);
        reply(res, 200, template, 'text/html; charset=utf-8');
        return true;
      }
      if (resources.has(pathname) && pathname !== '/delivery/delivery.html') {
        reply(res, 200, resources.get(pathname), pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
        return true;
      }
      if (pathname === '/llms.txt') {
        reply(res, 200, '静态作品发布\n\ncurl 发布指南：' + new URL('/agent', admin).href + '\n', 'text/plain; charset=utf-8');
        return true;
      }
      if (pathname === '/legacy') return false;
      if (parts.length < 2 || !slugPattern.test(parts[1])) throw denied();
      const path = '/' + parts[0] + '/' + parts[1];
      const work = store.state.works[store.state.paths[path]];
      if (!work) throw denied();
      if (offline(work)) throw problem(410, 'OFFLINE', statuses[work.status]);
      if (work.status !== 'published') throw denied();
      const tail = parts.slice(2).join('/');
      if (tail && !validPath(tail.replace(/\/$/, ''))) throw denied();
      if (path !== work.path) {
        const encodedTail = parts.length > 2 ? '/' + encodePath(tail) : '';
        res.writeHead(302, { Location: work.path + encodedTail + search });
        res.end();
        return true;
      }
      const name = entryAt(work, tail);
      if (!name) throw denied();
      const href = contentURL(work.id, name).href + search;
      if (types[ext(name)] !== 'text/html' && (!image(name) || tail)) {
        res.writeHead(302, { Location: href });
        res.end();
        return true;
      }
      if (req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' &&
        !/prefetch/i.test(req.headers['sec-purpose'] ?? '') && !/bot|crawler|spider/i.test(req.headers['user-agent'] ?? '') &&
        !seen.has(work.id) && Date.now() - Date.parse(work.publishedAt) < 24 * 60 * 60_000) {
        seen.set(work.id, Date.parse(work.publishedAt) + 24 * 60 * 60_000);
        opened.add(work.id);
      }
      res.setHeader('X-MIAO-Work', work.id);
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; frame-src " + contentURL(work.id).href);
      reply(res, 200, page(work.title, '<link rel="stylesheet" href="/delivery/delivery.css"><body class="viewer"><iframe title="' + escape(work.title) +
        '" data-src="' + escape(href) + '" sandbox="allow-scripts allow-top-navigation-by-user-activation" referrerpolicy="no-referrer"></iframe>' +
        '<script src="/delivery/frame.js"></script><noscript><a href="' + escape(href) + '">打开作品</a></noscript></body>'), 'text/html; charset=utf-8');
      return true;
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return true; }
      if (error.status === 429) res.setHeader('Retry-After', error.details?.retry_after ?? 2);
      if (!error.status) console.error('发布请求失败', error.code ?? error.name);
      const status = error.status || 503;
      const message = error.status ? error.message : '服务暂时不可用，请先查询作品状态';
      const request_id = random(8);
      if (raw.startsWith('/v1/')) reply(res, status, { error: { code: error.code && error.status ? error.code : 'PUBLISH_UNAVAILABLE', message, ...error.details }, request_id });
      else reply(res, status, page(message, '<main><h1>' + escape(message) + '</h1></main>'), 'text/html; charset=utf-8');
      return true;
    }
  }

  async function view(req, res, { segments, search }) {
    try {
      const id = segments[1];
      if (!idPattern.test(id)) throw denied();
      if (!readMethods.has(req.method)) throw problem(405, 'READ_ONLY', '该地址只读');
      const work = store.state.works[id];
      if (!work || !work.path) throw denied();
      if (offline(work)) throw problem(410, 'OFFLINE', statuses[work.status]);
      if (work.status !== 'published') throw denied();
      const name = segments.slice(2).join('/');
      if (name && !validPath(name.replace(/\/$/, ''))) throw denied();
      const entry = entryAt(work, name);
      if (!entry) throw denied();
      if (!name) {
        res.writeHead(302, { Location: contentURL(id, entry).pathname + search });
        res.end();
        return true;
      }
      if (entry !== name && !name.endsWith('/')) {
        res.writeHead(302, { Location: contentURL(id, name).pathname + '/' + search });
        res.end();
        return true;
      }
      const path = join(store.directory(id), entry);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || info.size !== work.files.find(file => file.path === entry).bytes) throw denied();
      const raw = req.method === 'GET' ? await readFile(path) : null;
      if (store.state.works[id]?.status !== 'published') throw problem(410, 'OFFLINE', '作品已下架');
      res.setHeader('X-MIAO-Work', id);
      res.setHeader('Access-Control-Allow-Origin', '*');
      const scope = contentURL(id).href;
      res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-top-navigation-by-user-activation; default-src 'none'; " +
        "script-src " + scope + " 'unsafe-inline'; style-src " + scope + " 'unsafe-inline'; img-src " + scope + " data: blob:; " +
        "font-src " + scope + "; media-src " + scope + "; connect-src " + scope + "; " +
        "worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors " + admin.origin);
      const type = types[ext(entry)];
      const mime = type + (type.startsWith('text/') || type === 'application/json' ? '; charset=utf-8' : '');
      if (req.method === 'HEAD') {
        if (!markdown(entry) && !['html', 'htm', 'css', 'js', 'mjs'].includes(ext(entry))) res.setHeader('Content-Length', info.size);
        res.writeHead(200, { 'Content-Type': mime });
        res.end();
      } else if (markdown(entry)) {
        const current = store.state.works[id];
        const address = new URL('/' + encodePath(entry), 'https://miao.invalid');
        const body = renderMarkdown(raw.toString('utf8'), url => {
          if (url.startsWith('#')) return;
          try {
            const link = new URL(url, address);
            return link.origin === address.origin
              ? new URL(current.path + link.pathname + link.search + link.hash, admin).href
              : link.href;
          } catch { return undefined; }
        }, url => rootAsset(url, contentPath(id)));
        reply(res, 200, page(work.title, '<style>body{max-width:48rem;margin:2rem auto;padding:0 1rem;font:17px/1.65 system-ui;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre,table{display:block;overflow:auto}pre{background:#f3f4f6;padding:1rem}td,th{padding:.3rem .6rem;border:1px solid #ddd}table{border-collapse:collapse}blockquote{border-left:.2em solid #ddd;padding-left:1em;margin-left:0}a{color:#165582}</style><main>' + body + '</main>'), mime);
      } else if (type === 'application/json') {
        res.writeHead(200, { 'Content-Type': mime, 'Content-Length': raw.length });
        res.end(raw);
      } else reply(res, 200, routeStatic(entry, raw, contentPath(id)), mime);
      return true;
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return true; }
      if (!error.status) console.error('静态读取失败', error.code ?? error.name);
      reply(res, error.status || 503, { error: error.status ? error.message : '内容暂时不可用' });
      return true;
    }
  }

  return { attach, close, manage, startCleanup };
}
