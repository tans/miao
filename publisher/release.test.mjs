import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { releaseInfo } from './release.mjs';

test('显示独立产品版本且保留构建提交号', async () => {
  const {version} = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  const commit = 'a'.repeat(40);
  const rel = releaseInfo(version, commit + '\n');
  assert.equal(rel.version, version);
  assert.equal(rel.commit, commit);
  assert.ok(rel.versionLabel.startsWith('v' + version + ' · '));
  assert.ok(rel.versionLabel.includes('aaaaaaaa</a>'));
  assert.equal(releaseInfo(version).versionLabel, 'v' + version + ' · 开发版');
  assert.throws(() => releaseInfo('<script>'));
  assert.throws(() => releaseInfo(version, '<script>'));
});
