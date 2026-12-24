import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkFiles, ignored, limits } from './files.mjs';

const commands = new Set(['publish', 'commit', 'login', 'logout', 'list', 'status', 'claim', 'unpublish', 'delete', 'export', 'import']);
const usage = 'node publish.mjs <publish|commit|login|logout|list|status|claim|unpublish|delete|export|import> [文件或作品 ID] --base https://管理站 [--json]';
const bad = message => Object.assign(new Error(message), { exit: 2 });
const identity = message => Object.assign(new Error(message), { exit: 4 });
const idPattern = /^w-[a-f0-9]{24}$/;
const tokenPattern = /^miao_guest_[a-f0-9]{64}$/;

async function readJSON(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw bad('本机凭证文件格式无效');
    throw error;
  }
}

async function writePrivate(path, data, replace = false) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (!replace) {
    await writeFile(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    return;
  }
  const temporary = path + '.' + randomUUID();
  try {
    await writePrivate(temporary, data);
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function canonicalTarget(path) {
  const absolute = resolve(path);
  try { return await realpath(absolute); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return join(await canonicalTarget(dirname(absolute)), basename(absolute));
  }
}

async function scan(path, rows, prefix = '', size = { total: 0 }) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw bad('不接受符号链接：' + (prefix || basename(path)));
  if (info.isDirectory()) {
    for (const name of await readdir(path)) {
      const file = prefix ? prefix + '/' + name : name;
      if (!ignored(file)) await scan(join(path, name), rows, file, size);
    }
    return;
  }
  if (!info.isFile()) throw bad('不接受特殊文件：' + (prefix || basename(path)));
  const name = prefix || basename(path);
  size.total += info.size;
  if (info.size > limits.file || size.total > limits.work || rows.length >= limits.count) throw bad('文件数量或体积超限：' + name);
  rows.push({ path: name, base64: (await readFile(path)).toString('base64') });
}

export async function run(args) {
  let modeJSON = args.includes('--json');
  const emit = value => console.log(JSON.stringify(value));
  try {
    const { values: opts, positionals: [command, target, ...extra] } = parseArgs({
      args, allowPositionals: true, options: {
        base: { type: 'string' }, path: { type: 'string' }, entry: { type: 'string' },
        guest: { type: 'boolean' }, mine: { type: 'boolean' }, json: { type: 'boolean' },
        yes: { type: 'boolean' }, help: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
        'receipt-out': { type: 'string' }, 'on-conflict': { type: 'string' }, 'token-file': { type: 'string' },
        'idempotency-key': { type: 'string' }, out: { type: 'string' }
      }
    });
    modeJSON = opts.json;
    if (opts.help) { console.log(usage); return; }
    if (!commands.has(command) || extra.length) throw bad(usage);
    if (opts.guest && opts.mine) throw bad('--guest 与 --mine 只能选择一项');
    let origin;
    try { origin = new URL(opts.base ?? process.env.MIAO_URL ?? 'http://localhost:7070'); }
    catch { throw bad('管理站地址无效'); }
    if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)))) {
      throw bad('请填写完整的 HTTPS 管理站 origin，或使用本机 HTTP');
    }
    const config = join(resolve(process.env.MIAO_CONFIG_DIR || join(homedir(), '.config', 'miao')),
      createHash('sha256').update(origin.origin).digest('hex').slice(0, 24));
    const sessionFile = join(config, 'account.json');
    const receiptFile = id => join(config, id + '.miao-key');
    const accountToken = process.env.MIAO_ACCOUNT_TOKEN ?? (await readJSON(sessionFile))?.token;
    const credentials = id => readJSON(receiptFile(id));
    async function request(path, { method = 'GET', data, token = accountToken, guest, key } = {}) {
      const headers = {};
      if (token) headers.Authorization = 'Bearer ' + token;
      if (guest) headers['X-Guest-Token'] = guest;
      if (key) headers['Idempotency-Key'] = key;
      if (data !== undefined) headers['Content-Type'] = 'application/json';
      let response;
      try {
        response = await fetch(new URL('/v1' + path, origin), {
          method, headers, body: data === undefined ? undefined : JSON.stringify(data), redirect: 'error', signal: AbortSignal.timeout(60_000)
        });
      } catch {
        throw Object.assign(new Error('连接中断，请先查询作品状态'), { exit: 5 });
      }
      const body = await response.json().catch(() => null);
      if (!response.ok || body === null) {
        const codes = response.status === 401 || response.status === 403 ? 4 : response.status === 409 ? 3 :
          response.status >= 500 || response.status === 429 ? 5 : 2;
        throw Object.assign(new Error(body?.error?.message ?? '请求失败：HTTP ' + response.status), {
          exit: codes, code: body?.error?.code ?? 'HTTP_ERROR', details: body?.error
        });
      }
      return body;
    }
    async function account() {
      if (!accountToken) throw identity('请先登录 MIAO');
      const current = await request('/session');
      if (!current.space) throw identity('账号令牌无效或已经撤销');
      return current.space;
    }
    function validReceipt(receipt) {
      if (!idPattern.test(receipt?.work_id ?? '') || !tokenPattern.test(receipt?.guest_token ?? '')) throw bad('游客凭证格式无效');
      if (receipt.origin && receipt.origin !== origin.origin) throw bad('凭证属于另一管理站');
      return receipt;
    }
    async function complete(id, receipt) {
      const url = '/works/' + id;
      const auth = { guest: receipt?.guest_token };
      const key = opts['idempotency-key'] ?? randomUUID();
      let result;
      try {
        result = await request(url + '/publish', { ...auth, method: 'POST', key,
          data: { path: opts.path, on_conflict: opts['on-conflict'] ?? 'fail' } });
      } catch (error) {
        if (error.exit === 5) {
          for (let attempt = 0; attempt < 5; attempt++) {
            const status = await request(url, auth).catch(() => null);
            if (status?.status === 'published') { result = status; break; }
            if (status?.status !== 'publishing') break;
            await new Promise(done => setTimeout(done, 1000));
          }
        }
        if (!result) {
          error.details = { ...error.details, id, receipt_saved: Boolean(receipt), idempotency_key: key };
          throw error;
        }
      }
      if (receipt) {
        const completeReceipt = { ...receipt, guest_path: result.path, published_at: result.published_at };
        try { await writePrivate(receiptFile(id), completeReceipt, true); }
        catch { console.error('已保存作品凭证。无法补写可选的地址和时间字段。'); }
      }
      return { ...result, receipt_saved: Boolean(receipt) };
    }

    let output;
    if (command === 'login') {
      const token = opts['token-file'] ? (await readFile(opts['token-file'], 'utf8')).trim() : process.env.MIAO_ACCOUNT_TOKEN;
      if (!/^miao_account_[a-f0-9]{64}$/.test(token ?? '')) throw identity('请通过 MIAO_ACCOUNT_TOKEN 或 --token-file 提供账号令牌');
      const result = await request('/session', { token });
      if (!result.space) throw identity('账号令牌无效或已经撤销');
      await writePrivate(sessionFile, { token }, true);
      output = { space: result.space };
    } else if (command === 'logout') {
      await rm(sessionFile, { force: true });
      output = { status: 'logged_out' };
    } else if (command === 'list') {
      await account();
      output = { works: [], bytes: 0, quota: 0 };
      let offset = 0;
      while (offset !== null) {
        const result = await request('/me/works?offset=' + offset);
        output.works.push(...result.works);
        output.bytes = result.bytes;
        output.quota = result.quota;
        offset = result.next_offset;
      }
    } else if (command === 'publish') {
      if (!target) throw bad('请提供文件或目录路径');
      const files = [];
      await scan(resolve(target), files);
      const checked = checkFiles(files, opts.entry);
      if (opts['dry-run']) {
        output = { status: 'validated', entry: checked.entry, files: checked.files.size, bytes: checked.bytes };
      } else {
        const personal = opts.mine || (!opts.guest && accountToken);
        const space = personal ? await account() : 'guest';
        const input = await realpath(target);
        const configPath = await canonicalTarget(config);
        const explicit = opts['receipt-out'] ? await canonicalTarget(opts['receipt-out']) : null;
        if (explicit && personal) throw bad('只有游客发布需要 --receipt-out');
        if (!personal && (await lstat(input)).isDirectory()) {
          for (const location of [configPath, explicit].filter(Boolean)) {
            const rel = relative(input, location);
            if (!rel || (!rel.startsWith('..' + '/') && rel !== '..' && !isAbsolute(rel))) throw bad('凭证必须保存在作品目录以外');
          }
        }
        await mkdir(config, { recursive: true, mode: 0o700 });
        const staged = await request('/uploads', {
          method: 'POST', data: { space: personal ? 'mine' : 'guest', expected_space: space, files,
            entry: checked.entry, title: basename(input), channel: 'cli' }
        });
        const ownReceipt = receiptFile(staged.id);
        const saved = staged.guest_token && {
          work_id: staged.id, guest_token: staged.guest_token, guest_path: null, published_at: null, origin: origin.origin
        };
        if (saved) {
          await writePrivate(ownReceipt, saved);
          if (explicit) await writePrivate(explicit, saved);
        }
        output = await complete(staged.id, saved);
      }
    } else if (command === 'import') {
      if (!target) throw bad('请提供要导入的凭证文件');
      const receipt = validReceipt(await readJSON(resolve(target)));
      const work = await request('/works/' + receipt.work_id, { guest: receipt.guest_token });
      await writePrivate(receiptFile(work.id), { ...receipt, origin: origin.origin, guest_path: work.path, published_at: work.published_at }, true);
      output = { id: work.id, status: work.status, receipt_saved: true };
    } else {
      if (!idPattern.test(target ?? '')) throw bad('请提供有效的作品 ID');
      const receipt = await credentials(target);
      const guest = receipt?.guest_token;
      const url = '/works/' + target;
      if (command === 'commit') output = await complete(target, receipt);
      if (command === 'status') output = await request(url, { guest });
      if (command === 'export') {
        if (!opts.out || !receipt) throw bad('需要本机作品凭证和 --out 私有文件路径');
        const work = await request(url, { guest });
        await writePrivate(resolve(opts.out), { ...receipt, guest_path: work.path, published_at: work.published_at });
        output = { id: target, receipt_saved: true };
      }
      if (['claim', 'unpublish', 'delete'].includes(command) && !opts.yes) throw bad('请核对目标作品，再用 --yes 确认');
      if (command === 'claim') {
        if (!guest) throw bad('请先导入游客凭证');
        const space = await account();
        const key = opts['idempotency-key'] ?? randomUUID();
        try {
          output = await request(url + '/claim', { guest, method: 'POST', key, data: { expected_space: space, path: opts.path } });
        } catch (error) {
          if (error.exit === 5) {
            const status = await request(url, { guest }).catch(() => null);
            if (status?.space === space && status.previous_url) output = status;
          }
          if (!output) throw error;
        }
        await rm(receiptFile(target), { force: true });
      }
      if (command === 'unpublish') output = await request(url + '/unpublish', { guest, method: 'POST' });
      if (command === 'delete') output = await request(url, { guest, method: 'DELETE' });
    }
    emit(output);
  } catch (error) {
    if (modeJSON) emit({ error: { code: error.code ?? 'CLI_ERROR', message: error.message, ...error.details } });
    else console.error(error.message);
    process.exitCode = error.exit ?? (error.status ? 2 : 1);
  }
}
