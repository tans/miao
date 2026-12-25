import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createPublisher } from './server.mjs';
import { createDelivery } from './delivery.mjs';
const issuer='https://oneauth.example.test',adminOrigin='http://localhost:7070',contentOrigin='http://127.0.0.1:7071';
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const pem=publicKey.export({type:'spki',format:'pem'});
const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const mint=(email,aud)=>{const iat=Math.floor(Date.now()/1000),data=b64({alg:'EdDSA',typ:'JWT'})+'.'+b64({iss:issuer,aud,email,iat,exp:iat+60});return data+'.'+sign(null,Buffer.from(data),privateKey).toString('base64url')};
const cookie=r=>r.headers.getSetCookie().map(v=>v.split(';')[0]);
test('OneAuth web login, personal space, guest claim and restart',async()=>{
 const root=await mkdtemp(join(tmpdir(),'miao-oneauth-http-'));
 const legacy='miao_account_'+'a'.repeat(64);let management,delivery,base;
 async function start(){
  const p=await createPublisher({root,adminOrigin,contentOrigin,allowAnonymous:true});
  management=p.management;
  delivery=await createDelivery({root,adminOrigin,accounts:{legacy},oneauthIssuer:issuer,oneauthFetch:async url=>{assert.equal(url,issuer+'/public-key.pem');return new Response(pem)}});
  p.enableDelivery(delivery);management.listen(0,'127.0.0.1');await once(management,'listening');
  base='http://127.0.0.1:'+management.address().port;
 }
 async function stop(){if(management?.listening)await new Promise(r=>management.close(r));await delivery?.close();delivery=null;}
 const request=(path,opts={})=>fetch(base+path,{redirect:'manual',...opts});
 const post=(path,body,headers={})=>request(path,{method:'POST',headers:{origin:adminOrigin,'content-type':'application/json',...headers},body:JSON.stringify(body)});
 async function login(email){
  const begin=await request('/auth/oneauth/start?return_to=%2Fworks');assert.equal(begin.status,303);
  const callback=new URL(begin.headers.get('location')).searchParams.get('return_to'),u=new URL(callback);
  assert.match(callback,/^http:\/\/localhost:7070\/auth\/oneauth\/callback\?state=/);
  u.searchParams.set('token',mint(email,callback));
  const path=u.pathname+u.search;
  const done=await request(path,{headers:{cookie:cookie(begin)[0]}});assert.equal(done.status,303);assert.equal(done.headers.get('location'),'/works');
  const user=cookie(done).find(x=>x.startsWith('miao_session='));
  assert(user);const result=await(await request('/v1/session',{headers:{cookie:user}})).json();assert.equal(result.email,email);assert.match(result.space,/^u-[a-f0-9]{20}$/);
  const replay=await request(path,{headers:{cookie:cookie(begin)[0]}});assert.equal(replay.headers.get('location'),'/works?login_error=oneauth');
  return {cookie:user,space:result.space};
 }
 try{
  await start();
  const home=await(await request('/')).text();assert.match(home,/data-oneauth="enabled"/);assert.doesNotMatch(home,/login-form/);
  assert.equal((await post('/v1/session',{space:'legacy',token:legacy})).status,405);
  assert.equal((await(await request('/v1/session',{headers:{authorization:'Bearer '+legacy}})).json()).space,'legacy');
  const guest=await(await post('/v1/uploads',{space:'guest',files:[{path:'index.html',base64:Buffer.from('<h1>Test</h1>').toString('base64')}]})).json();
  const pub=await post('/v1/works/'+guest.id+'/publish',{path:'guest-example'},{'x-guest-token':guest.guest_token,'idempotency-key':'publish-test-0001'});assert.equal(pub.status,200);
  const a=await login('a@example.test');
  const claim=await post('/v1/works/'+guest.id+'/claim',{expected_space:a.space,path:'claimed-example'},{cookie:a.cookie,'x-guest-token':guest.guest_token,'idempotency-key':'claim-test-00001'});assert.equal(claim.status,200);
  const old=await request('/guest/guest-example?x=1');assert.equal(old.status,302);assert.equal(old.headers.get('location'),'/'+a.space+'/claimed-example?x=1');
  const b=await login('b@example.test');assert.notEqual(a.space,b.space);assert.equal((await request('/v1/works/'+guest.id,{headers:{cookie:b.cookie}})).status,404);
  assert.equal((await request('/v1/works/'+guest.id,{headers:{cookie:a.cookie}})).status,200);
  await stop();await start();const again=await login('a@example.test');assert.equal(again.space,a.space);assert.equal((await request('/v1/works/'+guest.id,{headers:{cookie:again.cookie}})).status,200);
 }finally{await stop();await rm(root,{recursive:true,force:true})}
});
