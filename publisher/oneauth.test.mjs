import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import {createOneAuth, identitySpace, verifyIdentity} from './oneauth.mjs';
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const pem=publicKey.export({format:'pem',type:'spki'});
const issuer='https://oneauth.example.test', app='https://m.example.test';
const clock=()=>1798113600000;
const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
function mint(email,aud,changes={}){
 const time=Math.floor(clock()/1000);
 const data=b64({alg:'EdDSA',typ:'JWT',kid:'test'})+'.'+b64({iss:issuer,aud,email,iat:time,exp:time+60,...changes});
 return data+'.'+sign(null,Buffer.from(data),privateKey).toString('base64url');
}
function challenge(flow,dest='/works'){const s=flow.begin(dest);return {...s,callback:new URL(s.location).searchParams.get('return_to')};}
test('verifies signed callback bound to browser state, audience and expiry',async()=>{
 let fetches=0;const f=createOneAuth({issuer,adminOrigin:app,clock,fetcher:async u=>{assert.equal(u,issuer+'/public-key.pem');fetches++;return new Response(pem)}});
 const a=challenge(f);const token=mint('a@example.test',a.callback);
 await assert.rejects(f.complete({state:a.state,cookie:'wrong',token}));
 const result=await f.complete({state:a.state,cookie:a.state,token});assert.equal(result.email,'a@example.test');assert.equal(result.returnTo,'/works');
 await assert.rejects(f.complete({state:a.state,cookie:a.state,token}));
 const b=challenge(f,'https://evil.test');const second=await f.complete({state:b.state,cookie:b.state,token:mint('a@example.test',b.callback)});
 assert.equal(second.identity,result.identity);assert.equal(second.returnTo,'/works');assert.equal(fetches,1);
 const wrong=challenge(f);await assert.rejects(f.complete({state:wrong.state,cookie:wrong.state,token:mint('a@example.test',a.callback)}));
 const invalid=challenge(f);await assert.rejects(f.complete({state:invalid.state,cookie:invalid.state,token:mint('a@example.test',invalid.callback,{exp:Math.floor(clock()/1000)-1})}));
 const tamper=challenge(f);const parts=mint('a@example.test',tamper.callback).split('.');parts[1]=b64({...JSON.parse(Buffer.from(parts[1],'base64url')),email:'b@example.test'});
 await assert.rejects(f.complete({state:tamper.state,cookie:tamper.state,token:parts.join('.')}));
 assert.throws(()=>createOneAuth({issuer:'http://localhost:3000',adminOrigin:app}));
});
test('allocates separate stable opaque spaces, never reuses legacy names',async()=>{
 let state={version:1,works:{a:{space:'old'}}};const store={run:async action=>action(structuredClone(state),async next=>{state=structuredClone(next)})};
 const a=await identitySpace(store,'a'.repeat(64),['legacy']);
 assert.match(a,/^u-[a-f0-9]{20}$/);assert.equal(await identitySpace(store,'a'.repeat(64),['legacy']),a);
 const b=await identitySpace(store,'b'.repeat(64),['legacy']);assert.notEqual(a,b);assert.equal(state.works.a.space,'old');
 await assert.rejects(identitySpace(store,'a'.repeat(64),[a]));
});
