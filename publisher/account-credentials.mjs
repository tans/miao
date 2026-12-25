// Personal credentials belong to a verified OneAuth identity and its stable space.
import {createHash,randomBytes,createCipheriv,createDecipheriv} from 'node:crypto';
const hash=x=>createHash('sha256').update(x).digest('hex');
const validToken=x=>typeof x==='string'&&/^miao_account_[a-f0-9]{64}$/.test(x);
const own=(o,k)=>Object.hasOwn(o??{},k);
function verifyOwner(state,identity,space){
 if(!/^[a-f0-9]{64}$/.test(identity||'')||state.oneauthIdentities?.[identity]!==space)throw Error('SPACE_CHANGED');
}
function seal(token,key,identity){
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
 cipher.setAAD(Buffer.from(identity));
 const data=Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
 return [iv,cipher.getAuthTag(),data].map(x=>x.toString('base64url')).join('.');
}
export function revealPersonal(store,identity,space){
 verifyOwner(store.state,identity,space);
 const record=store.state.oneauthTokens?.[space];
 if(!record?.sealed)throw Error('TOKEN_NOT_RECOVERABLE');
 try {
  const [iv,tag,data]=record.sealed.split('.').map(x=>Buffer.from(x,'base64url'));
  const decipher=createDecipheriv('aes-256-gcm',store.tokenKey,iv);
  decipher.setAAD(Buffer.from(identity));decipher.setAuthTag(tag);
  const token=Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8');
  if(!validToken(token)||hash(token)!==record.hash)throw Error('invalid token');
  return token;
 }catch{throw Error('TOKEN_NOT_RECOVERABLE');}
}
export function personalInfo(state,identity,space){
 verifyOwner(state,identity,space);
 const record=own(state.oneauthTokens,space)?state.oneauthTokens[space]:null;
 return {space,active:!!record,created_at:record?.created_at??null,recoverable:!!record?.sealed};
}
export function personalSpace(state,token){
 if(!validToken(token))return;
 const digest=hash(token);
 for(const [space,record] of Object.entries(state.oneauthTokens??{}))if(record.hash===digest)return space;
}
export function legacySpace(state,token,legacyTokens){
 if(!validToken(token))return;
 const space=legacyTokens.get(hash(token));
 if(space&&!Object.values(state.oneauthLegacyLinks??{}).includes(space))return space;
}
export async function issuePersonal(store,identity,space,{replace=false,automatic=false}={}){
 return store.run(async(state,save)=>{
  verifyOwner(state,identity,space);state.oneauthTokens??={};
  const record=state.oneauthTokens[space];
  // Upgrade a hash-only token once, when the owner signs in; revoked tokens stay revoked.
  if(automatic&&(record?.sealed||(!record&&own(state.oneauthTokenHistory,identity))))return personalInfo(state,identity,space);
  if(record&&!replace&&!(automatic&&!record.sealed))throw Error('TOKEN_EXISTS');
  const token='miao_account_'+randomBytes(32).toString('hex');
  (state.oneauthTokenHistory??={})[identity]=true;
  state.oneauthTokens[space]={hash:hash(token),sealed:seal(token,store.tokenKey,identity),created_at:new Date().toISOString()};
  await save(state);
  return {...personalInfo(state,identity,space),token};
 });
}
export async function revokePersonal(store,identity,space){
 return store.run(async(state,save)=>{
  verifyOwner(state,identity,space);
  if(own(state.oneauthTokens,space))delete state.oneauthTokens[space];
  (state.oneauthTokenHistory??={})[identity]=true;
  await save(state);
  return personalInfo(state,identity,space);
 });
}
export async function renamePersonalSpace(store,{identity,space,target,legacySpaces,origin}){
 return store.run(async(state,save)=>{
  verifyOwner(state,identity,space);
  if(target===space)return {space};
  const works=Object.values(state.works);
  if(legacySpaces.includes(target)||Object.values(state.oneauthIdentities).includes(target)||
     own(state.oneauthRetiredSpaces,target)||works.some(work=>work.space===target)||
     Object.keys(state.paths).some(path=>path.startsWith('/'+target+'/')))throw Error('SPACE_TAKEN');

  (state.oneauthRetiredSpaces??={})[space]=true;
  state.oneauthIdentities[identity]=target;
  if(own(state.oneauthTokens,space)){
   state.oneauthTokens[target]=state.oneauthTokens[space];
   delete state.oneauthTokens[space];
  }
  for(const work of works){
   if(work.space!==space)continue;
   work.space=target;
   if(!work.path)continue;
   work.path='/'+target+work.path.slice(space.length+1);
   state.paths[work.path]=work.id;
   // Stored retries still return the same operation, with its current URL.
   for(const result of [work.publish?.result,work.claim?.result]){
    if(result)Object.assign(result,{space:target,path:work.path,url:new URL(work.path,origin).href});
   }
  }
  await save(state);
  return {space:target};
 });
}
// Explicit one-time legacy binding, never merge or move work paths. The caller
// supplies the pre-existing private token and names its exact space.
export async function linkLegacySpace(store,{identity,space,target,token,legacyTokens}){
 return store.run(async(state,save)=>{
  verifyOwner(state,identity,space);
  const old=legacySpace(state,token,legacyTokens);
  if(!old||old!==target)throw Error('LEGACY_DENIED');
  if(space===target||Object.values(state.oneauthIdentities).includes(target))throw Error('SPACE_TAKEN');
  if(Object.values(state.works).some(work=>work.space===space)||own(state.oneauthTokens,space))throw Error('SPACE_NOT_EMPTY');
  state.oneauthLegacyLinks??={};
  if(own(state.oneauthLegacyLinks,identity))throw Error('SPACE_TAKEN');
  (state.oneauthRetiredSpaces??={})[space]=true;
  state.oneauthIdentities[identity]=target;state.oneauthLegacyLinks[identity]=target;
  await save(state);
  return {space:target};
 });
}
