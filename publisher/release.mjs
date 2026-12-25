// Version and build provenance are independent; the deploy health check uses commit.
export function releaseInfo(version, revision = '') {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('无效的产品版本号');
  const commit = revision.trim() || null;
  if (commit && !/^[a-f0-9]{40}$/.test(commit)) throw new Error('无效的发布提交号');
  const versionLabel = 'v' + version + (commit
    ? ' · <a href="https://github.com/tans/miao/commit/' + commit + '" title="' + commit + '">' + commit.slice(0, 8) + '</a>'
    : ' · 开发版');
  return {version, commit, versionLabel};
}
