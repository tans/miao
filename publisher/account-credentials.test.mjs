import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {personalInfo, revealPersonal, personalSpace, legacySpace, issuePersonal, revokePersonal, linkLegacySpace} from './account-credentials.mjs';
import {identitySpace} from './oneauth.mjs';
const a='a'.repeat(64),b='b'.repeat(64);
const legacy='miao_account_'+'c'.repeat(64);
const legacyTokens=new Map([[createHash('sha256').update(legacy).digest('hex'),'old-space']]);
function storeFixture(works={}){
 let state={version:1,works,oneauthIdentities:{[a]:'space-a',[b]:'space-b'}},pending=Promise.resolve();
 return {tokenKey:randomBytes(32),get state(){return state},run(action){const p=pending.then(()=>action(structuredClone(state),async next=>{state=structuredClone(next)}));pending=p.catch(()=>{});return p}};
}
test('one personal token, encrypted at rest, reveal, explicit rotate and owner-scoped revoke',async()=>{
 const s=storeFixture();assert.equal(personalInfo(s.state,a,'space-a').active,false);
 const first=await issuePersonal(s,a,'space-a');assert.match(first.token,/^miao_account_[a-f0-9]{64}$/);assert.equal(personalSpace(s.state,first.token),'space-a');
 assert(!JSON.stringify(s.state).includes(first.token));assert.equal(personalInfo(s.state,a,'space-a').token,undefined);assert.equal(revealPersonal(s,a,'space-a'),first.token);assert.throws(()=>revealPersonal(s,b,'space-a'));
 await assert.rejects(issuePersonal(s,a,'space-b'));await assert.rejects(issuePersonal(s,a,'space-a'),/TOKEN_EXISTS/);
 const second=await issuePersonal(s,a,'space-a',{replace:true});assert.notEqual(first.token,second.token);
 assert.equal(personalSpace(s.state,first.token),undefined);assert.equal(personalSpace(s.state,second.token),'space-a');
 await assert.rejects(revokePersonal(s,b,'space-a'));
 await revokePersonal(s,a,'space-a');assert.equal(personalInfo(s.state,a,'space-a').active,false);assert.equal(personalSpace(s.state,second.token),undefined);assert.throws(()=>revealPersonal(s,a,'space-a'),/TOKEN_NOT_RECOVERABLE/);
});
test('explicit legacy binding preserves paths; old token is disabled only after proof',async()=>{
 const s=storeFixture({old:{space:'old-space',path:'/old-space/example',status:'published'}});
 assert.equal(legacySpace(s.state,legacy,legacyTokens),'old-space');
 await assert.rejects(linkLegacySpace(s,{identity:a,space:'space-a',target:'old-space',token:'wrong',legacyTokens}),/LEGACY_DENIED/);
 const personal=await issuePersonal(s,a,'space-a');
 await assert.rejects(linkLegacySpace(s,{identity:a,space:'space-a',target:'old-space',token:legacy,legacyTokens}),/SPACE_NOT_EMPTY/);
 await revokePersonal(s,a,'space-a');
 const linked=await linkLegacySpace(s,{identity:a,space:'space-a',target:'old-space',token:legacy,legacyTokens});assert.equal(linked.space,'old-space');
 assert.equal(s.state.works.old.path,'/old-space/example');assert.equal(legacySpace(s.state,legacy,legacyTokens),undefined);
 assert.equal(await identitySpace(s,a,['old-space']),'old-space');
 const token=await issuePersonal(s,a,'old-space');assert.equal(personalSpace(s.state,token.token),'old-space');
 await assert.rejects(linkLegacySpace(s,{identity:b,space:'space-b',target:'old-space',token:legacy,legacyTokens}),/LEGACY_DENIED/);
});
test('existing new-space work prevents binding instead of silently merging',async()=>{
 const s=storeFixture({mine:{space:'space-a',path:'/space-a/test'}});
 await assert.rejects(linkLegacySpace(s,{identity:a,space:'space-a',target:'old-space',token:legacy,legacyTokens}),/SPACE_NOT_EMPTY/);
 assert.equal(s.state.oneauthIdentities[a],'space-a');
});

test('hash-only Token is upgraded on login and old credential is invalidated',async()=>{
 const s=storeFixture();const token='miao_account_'+'f'.repeat(64);
 s.state.oneauthTokens={'space-a':{hash:createHash('sha256').update(token).digest('hex'),created_at:'2026-01-01'}};
 assert.equal(personalSpace(s.state,token),'space-a');
 assert.equal(personalInfo(s.state,a,'space-a').recoverable,false);
 assert.throws(()=>revealPersonal(s,a,'space-a'),/TOKEN_NOT_RECOVERABLE/);
 const newToken=(await issuePersonal(s,a,'space-a',{automatic:true})).token;
 assert.equal(personalSpace(s.state,token),undefined);
 assert.equal(revealPersonal(s,a,'space-a'),newToken);
});
