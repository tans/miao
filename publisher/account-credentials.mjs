// Personal credentials belong to a verified OneAuth identity and its stable space.
import {createHash,randomBytes} from 'node:crypto';
const hash=x=>createHash('sha256').update(x).digest('hex');
const validToken=x=>typeof x==='string'&&/^miao_account_[a-f0-9]{64}$/.test(x);
const own=(o,k)=>Object.hasOwn(o??{},k);
function verifyOwner(state,identity,space){
 if(!/^[a-f0-9]{64}$/.test(identity||'')||state.oneauthIdentities?.[identity]!==space)throw Error('SPACE_CHANGED');
}
export function personalInfo(state,identity,space){
 verifyOwner(state,identity,space);
 const record=state.oneauthTokens?.[space];
 return {space,active:!!record,created_at:record?.created_at??null};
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
export async function issuePersonal(store,identity,space,replace=false){
 const token='miao_account_'+randomBytes(32).toString('hex');
 return store.run(async(state,save)=>{
  verifyOwner(state,identity,space);state.oneauthTokens??={};
  if(own(state.oneauthTokens,space)&&replace!==true)throw Error("TOKEN_EXISTS");
  state.oneauthTokens[space]={hash:hash(token),created_at:new Date().toISOString()};
  await save(state);
  return {...personalInfo(state,identity,space),token};
 });
}
export async function revokePersonal(store,identity,space){
 return store.run(async(state,save)=>{
  verifyOwner(state,identity,space);if(own(state.oneauthTokens,space)){delete state.oneauthTokens[space];await save(state)}
  return personalInfo(state,identity,space);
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
  state.oneauthIdentities[identity]=target;state.oneauthLegacyLinks[identity]=target;
  await save(state);
  return {space:target};
 });
}
