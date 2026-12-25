import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublisher } from './server.mjs';

test('团队上传、静态访问、阻断覆盖与重启保留', async () => {
  const root=await mkdtemp(join(tmpdir(),'miao-test-'));
  const adminOrigin='http://localhost:7070';
  const contentOrigin='http://127.0.0.1:7071';
  const adminKey='only-for-local-automated-test';
  const servers=[];
  async function start(){
    const {management,viewer}=await createPublisher({root,adminOrigin,contentOrigin,adminKey});
    for(const server of [management,viewer]) {
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      servers.push(server);
    }
    return [management,viewer].map(x=>'http://127.0.0.1:'+x.address().port);
  }
  try {
    const [admin,content]=await start();
    const auth='Basic '+Buffer.from('team:'+adminKey).toString('base64');
    const f=(path,value)=>({path,base64:Buffer.from(value).toString('base64')});
    const files=[f('index.html','<script src="app.js"></script><img src="images/leaf.svg">'),
      f('app.js','document.body.dataset.ready = "yes";'),f('images/leaf.svg','<svg xmlns="http://www.w3.org/2000/svg"/>')];
    const post=(slug,files,origin=adminOrigin,token=auth)=>fetch(admin+'/publish',{method:'POST',
      headers:{Authorization:token,'Content-Type':'application/json',Origin:origin},body:JSON.stringify({slug,files})});
    assert.equal((await fetch(admin)).status,401);
    assert.match(await (await fetch(admin,{headers:{Authorization:auth}})).text(),/把文件变成网址/);
    assert.equal((await post('lab',files,contentOrigin)).status,403);
    assert.equal((await post('lab',files,adminOrigin,'')).status,401);
    const published=await post('lab',files);
    assert.equal(published.status,201);
    assert.equal((await published.json()).url,contentOrigin+'/lab/');
    assert.equal((await post('lab',files)).status,409);
    assert.equal((await fetch(content+'/lab',{redirect:'manual'})).status,308);
    const html=await fetch(content+'/lab/');
    assert.match(await html.text(),/app\.js/);
    assert.match(html.headers.get('content-security-policy'),/^sandbox allow-scripts;/);
    assert.doesNotMatch(html.headers.get('content-security-policy'),/allow-same-origin/);
    assert.match((await fetch(content+'/lab/app.js')).headers.get('content-type'),/^text\/javascript/);
    assert.match((await fetch(content+'/lab/images/leaf.svg')).headers.get('content-type'),/^image\/svg/);
    assert.equal((await fetch(content+'/publish',{method:'POST'})).status,405);
    assert.equal((await fetch(content+'/.staging/')).status,404);
    assert.equal((await post('bad',[...files,f('../escape.html','bad')])).status,400);
    assert.equal((await post('bad',[...files,f('.secret.txt','bad')])).status,400);
    assert.equal((await post('bad',[f('one.txt','no entry')])).status,400);
    assert.equal((await post('bad',[f('index.html','x'),f('a.txt','x'),f('a.txt/index.html','x')])).status,400);
    assert.equal((await post('md',[f('README.md','# 学员说明\n\n<script>')])).status,201);
    assert.match(await (await fetch(content+'/md/')).text(),/<h1>学员说明<\/h1>.*&lt;script&gt;/);
    const parallel=await Promise.all([post('race',files),post('race',files)]);
    assert.deepEqual(parallel.map(x=>x.status).sort(),[201,409]);
    await Promise.all(servers.splice(0).map(s=>new Promise(resolve=>s.close(resolve))));
    const [,restartedViewer]=await start();
    assert.match(await (await fetch(restartedViewer+'/lab/')).text(),/app\.js/);
  } finally {
    await Promise.all(servers.map(s=>new Promise(resolve=>s.close(resolve))));
    await rm(root,{recursive:true,force:true});
  }
});

test('匿名 Agent 可发布，跨站网页不能代发',async()=>{
  const root=await mkdtemp(join(tmpdir(),'miao-anon-'));
  const {management}=await createPublisher({root,adminOrigin:'http://localhost:7070',contentOrigin:'http://127.0.0.1:7071',allowAnonymous:true});
  try {
    management.listen(0,'127.0.0.1'); await once(management,'listening');
    const url='http://127.0.0.1:'+management.address().port+'/publish';
    const body=JSON.stringify({slug:'agent-demo',files:[{path:'index.html',base64:'PGgxPkhlbGxvPC9oMT4='}]});
    const headers={'Content-Type':'application/json'};
    assert.equal((await fetch(url,{method:'POST',headers:{...headers,Origin:'https://different.example'},body})).status,403);
    assert.equal((await fetch(url,{method:'POST',headers,body})).status,201);
    assert.equal((await fetch(url,{method:'POST',headers,body})).status,409);
  } finally {
    await new Promise(resolve=>management.close(resolve));
    await rm(root,{recursive:true,force:true});
  }
});


test('v2 静态发布工作台提供紧凑 DaisyUI 同源样式与原有入口', async () => {
  const root=await mkdtemp(join(tmpdir(),'miao-ui-'));
  const adminOrigin='http://localhost:7070';
  const contentOrigin='http://127.0.0.1:7071';
  const {management,enableDelivery}=await createPublisher({root,adminOrigin,contentOrigin,allowAnonymous:true});
  const {createDelivery}=await import('./delivery.mjs');
  const delivery=await createDelivery({root,adminOrigin});
  enableDelivery(delivery);
  try {
    management.listen(0,'127.0.0.1');
    await once(management,'listening');
    const origin='http://127.0.0.1:'+management.address().port;
    for (const path of ['/','/works','/agent','/report']) {
      const response=await fetch(origin+path);
      assert.equal(response.status,200);
      assert.match(response.headers.get('content-security-policy'),/default-src 'self'/);
      assert.doesNotMatch(response.headers.get('content-security-policy'),/https?:/);
      const html=await response.text();
      assert.match(html,/data-theme="light"/);
      assert.doesNotMatch(html,/id="login-form"/);
      assert.doesNotMatch(html,/<title>MIAO|<span>MIAO<\/span>/);
      assert.match(html,/aria-label="静态作品发布首页"/);
      assert.match(html,/href="\/delivery\/daisyui\.css"/);
      assert.match(html,/href="\/delivery\/delivery\.css"/);
      for (const id of ['drop','publication','session','guest-list','confirm-form','report-form']) {
        assert.ok(html.includes('id="'+id+'"'),'保留 '+id);
      }
    }
    const css=await fetch(origin+'/delivery/daisyui.css');
    assert.equal(css.status,200);
    assert.match(css.headers.get('content-type'),/^text\/css/);
    const vendor=await css.text();
    assert.match(vendor,/daisyUI 5\.7\.0 - MIT License/);
    assert.match(vendor,/\.btn\{@layer daisyui/);
    const theme=await(await fetch(origin+'/delivery/delivery.css')).text();
    assert.match(theme,/--color-primary:\s*#176bff/);
    const info=await fetch(origin+'/version');
    assert.equal(info.status,200);
    const metadata=await info.json();
    assert.match(metadata.version,/^\d+\.\d+\.\d+$/);
    assert.match(await (await fetch(origin+'/')).text(),new RegExp('v'+metadata.version.replaceAll('.','\\.')));
  } finally {
    await new Promise(resolve=>management.close(resolve));
    await delivery.close();
    await rm(root,{recursive:true,force:true});
  }
});
