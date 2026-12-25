import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { problem } from './files.mjs';

export const random = (size = 32) => randomBytes(size).toString('hex');
export const now = () => new Date().toISOString();

async function syncDirectory(path) {
  const file = await open(path, 'r');
  try { await file.sync(); }
  finally { await file.close(); }
}

// A single writer owns this directory. Each commit replaces the catalog as a
// unit so paths, credentials and inventory cannot diverge after a restart.
export async function openStore(root) {
  const directory = join(root, '.v2');
  const objects = join(directory, 'objects');
  const catalog = join(directory, 'catalog.json');
  await mkdir(objects, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, 'writer.lock');
  async function acquire() {
    let lock;
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('发布目录已锁定。确认原进程已退出后按运维文档恢复。');
      throw error;
    }
    await lock.writeFile(String(process.pid));
    await lock.close();
  }
  await acquire();
  const release = () => rm(lockPath, { force: true });
  try {
    let state = { version: 1, works: {}, paths: {}, reports: [] };
    try { state = JSON.parse(await readFile(catalog, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (state.version !== 1) throw new Error('发布目录版本无法识别');
    for (const name of await readdir(objects)) {
      if (!Object.hasOwn(state.works, name)) await rm(join(objects, name), { recursive: true, force: true });
    }
    for (const name of await readdir(directory)) {
      if (name.startsWith('.catalog-')) await rm(join(directory, name), { force: true });
    }
    // Keep a separate private key in the protected data directory, not the catalog.
    const tokenKeyPath = join(directory, 'token-key');
    let tokenKey;
    try { tokenKey = await readFile(tokenKeyPath); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      tokenKey = randomBytes(32);
      await writeFile(tokenKeyPath, tokenKey, { flag: 'wx', mode: 0o600, flush: true });
      await syncDirectory(directory);
    }
    if (tokenKey.length !== 32) throw new Error('个人 Token 密钥文件无效');
    let pending = Promise.resolve();
    async function save(next) {
      const temp = join(directory, '.catalog-' + random(8));
      const file = await open(temp, 'wx', 0o600);
      try {
        try {
          await file.writeFile(JSON.stringify(next));
          await file.sync();
        } finally { await file.close(); }
        await rename(temp, catalog);
        state = structuredClone(next);
        await syncDirectory(directory);
      } finally { await rm(temp, { force: true }); }
    }
    return {
      get state() { return state; },
      tokenKey,
      directory: id => join(objects, id),
      run(action) {
        const result = pending.then(() => action(structuredClone(state), save));
        pending = result.catch(() => {});
        return result;
      },
      async write(id, files) {
        const target = join(objects, id);
        await mkdir(target, { mode: 0o700 });
        try {
          const directories = new Set([objects, target]);
          for (const [name, bytes] of files) {
            const path = join(target, name);
            await mkdir(dirname(path), { recursive: true, mode: 0o700 });
            await writeFile(path, bytes, { flag: 'wx', mode: 0o600, flush: true });
            for (let host = dirname(path); host !== target; host = dirname(host)) directories.add(host);
          }
          for (const path of directories) await syncDirectory(path);
        } catch (error) {
          await rm(target, { recursive: true, force: true });
          throw error;
        }
      },
      async remove(id) {
        await rm(join(objects, id), { recursive: true, force: true });
        await syncDirectory(objects);
      },
      async close() { await pending; await release(); }
    };
  } catch (error) {
    await release();
    throw error;
  }
}

export const occupying = work => !['deleted', 'expired'].includes(work.status);
export const offline = work => ['offline', 'deleting', 'deleted', 'blocked'].includes(work.status);

export function quota(state, space, bytes, maximum, countLimit) {
  const works = Object.values(state.works).filter(work => work.space === space && occupying(work));
  if (works.length >= countLimit || works.reduce((sum, work) => sum + work.bytes, 0) + bytes > maximum) {
    throw problem(409, 'QUOTA_EXCEEDED', '空间额度不足');
  }
}
