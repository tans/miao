import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

if (['publish', 'commit', 'login', 'logout', 'list', 'status', 'claim', 'unpublish', 'delete', 'export', 'import', '--help'].includes(process.argv[2])) {
  const { run } = await import('./agent-cli.mjs');
  await run(process.argv.slice(2));
} else {
  const [base, folder, slug] = process.argv.slice(2);
  if (!base || !folder) {
    console.error('用法：node publish.mjs https://管理域名 ./作品目录 [作品路径]');
    process.exit(2);
  }
  const endpoint = new URL('/publish', base);
  if (endpoint.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(endpoint.hostname)) throw Error('非本机地址必须使用 HTTPS');
  const files=[];
  let size=0;
  async function scan(root, prefix='') {
    for (const row of await readdir(root,{withFileTypes:true})) {
      if (row.name.startsWith('.')) continue;
      const path=join(root,row.name);
      const relative=prefix+row.name;
      if (row.isDirectory()) { await scan(path,relative+'/'); continue; }
      if (!row.isFile()) continue;
      const info=await stat(path);
      size+=info.size;
      if(size>20*1024*1024 || files.length>=300) throw Error('超出上传限制：最多 300 个文件或 20 MiB');
      files.push({path:relative,base64:(await readFile(path)).toString('base64')});
    }
  }
  await scan(resolve(folder));
  const res=await fetch(endpoint,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({slug,files})});
  const reply=await res.json();
  if(!res.ok) {console.error(res.status,reply.error);process.exitCode=1;}
  else console.log(reply.url);
}
