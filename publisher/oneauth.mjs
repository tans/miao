// OneAuth adapter. No OAuth client registration or client secret is required.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
const random=()=>randomBytes(32).toString('hex');
const digest=x=>createHash('sha256').update(x).digest('hex');
const loopback=new Set(['localhost','127.0.0.1','[::1]']);
const validEmail=x=>typeof x==='string'&&x.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x)&&x===x.toLowerCase();
const own=(o,k)=>Object.hasOwn(o,k);
const decode=x=>JSON.parse(Buffer.from(x,'base64url').toString('utf8'));
function origin(raw){
 const u=new URL(raw);
 if(u.origin!==raw||!(u.protocol==='https:'||(u.protocol==='http:'&&loopback.has(u.hostname))))throw Error('OneAuth issuer 必须是 HTTPS 源，本地开发除外');
 return u.origin;
}
export function verifyIdentity(token,{publicKey,issuer,callback,now=Math.floor(Date.now()/1000)}){
 if(typeof token!=='string'||token.length>8192)throw Error('invalid identity');
 const parts=token.split('.');if(parts.length!==3||parts.some(x=>!x||!/^[A-Za-z0-9_-]+$/.test(x)))throw Error('invalid identity');
 const [a,b,c]=parts,header=decode(a),claims=decode(b),key=createPublicKey(publicKey);
 if(key.asymmetricKeyType!=='ed25519'||header.alg!=='EdDSA'||header.typ!=='JWT'||!verify(null,Buffer.from(a+'.'+b),key,Buffer.from(c,'base64url')))throw Error('invalid signature');
 if(claims.iss!==issuer||claims.aud!==callback||!Number.isSafeInteger(claims.exp)||!Number.isSafeInteger(claims.iat)||claims.exp<=now||claims.iat>now+5||claims.exp<=claims.iat||claims.exp-claims.iat>60||!validEmail(claims.email))throw Error('invalid claims');
 return claims.email;
}
export function createOneAuth({issuer,adminOrigin,fetcher=fetch,clock=Date.now,limit=1000}){
 issuer=origin(issuer);adminOrigin=origin(adminOrigin);
 if(adminOrigin.startsWith('https:')&&!issuer.startsWith('https:'))throw Error('公网应用必须使用 HTTPS OneAuth');
 const pending=new Map(),allowed=new Set(['/','/works','/space','/settings','/agent','/report']);
 let cachedKey,cacheUntil=0;
 async function publicKey(){
  if(cachedKey&&cacheUntil>clock())return cachedKey;
  const r=await fetcher(issuer+'/public-key.pem',{redirect:'error',signal:AbortSignal.timeout(5000),headers:{accept:'text/plain'}});
  if(!r.ok||Number(r.headers?.get('content-length')||0)>8192)throw Error('OneAuth public key unavailable');
  // Read with a hard limit, even if the server omits Content-Length.
  let n=0;const chunks=[];
  for await(const chunk of r.body){n+=chunk.length;if(n>8192)throw Error('OneAuth public key too large');chunks.push(Buffer.from(chunk));}
  const pem=Buffer.concat(chunks).toString('utf8');if(createPublicKey(pem).asymmetricKeyType!=='ed25519')throw Error('wrong signing key');
  cachedKey=pem;cacheUntil=clock()+5*60_000;return pem;
 }
 function cleanup(){for(const [key,v] of pending)if(v.expires<=clock())pending.delete(key);}
 function begin(returnTo){
  cleanup();if(pending.size>=limit)throw Error('too many login requests');
  const state=random(),callback=new URL('/auth/oneauth/callback',adminOrigin);
  callback.searchParams.set('state',state);
  pending.set(state,{callback:callback.href,returnTo:allowed.has(returnTo)?returnTo:'/works',expires:clock()+10*60_000});
  const login=new URL('/login',issuer);login.searchParams.set('return_to',callback.href);
  return {state,location:login.href};
 }
 async function complete({state,cookie,token}){
  cleanup();if(typeof state!=='string'||!/^[a-f0-9]{64}$/.test(state)||state!==cookie||!pending.has(state))throw Error('invalid login state');
  const record=pending.get(state);pending.delete(state);
  const email=verifyIdentity(token,{publicKey:await publicKey(),issuer,callback:record.callback,now:Math.floor(clock()/1000)});
  return {email, identity:digest(issuer+'\0'+email),returnTo:record.returnTo};
 }
 return {begin,complete,cleanup,issuer};
}
// The catalog transaction ties a verified identity to a random, stable space.
// Never infer an existing space from the email local part; preserve legacy owners.
export async function identitySpace(store,identity,legacySpaces=[]){
 if(!/^[a-f0-9]{64}$/.test(identity))throw Error('invalid identity key');
 return store.run(async(state,save)=>{
  if(!state.oneauthIdentities)state.oneauthIdentities={};
  const map=state.oneauthIdentities;
  if(own(map,identity)){
   const space=map[identity];if(legacySpaces.includes(space)&&state.oneauthLegacyLinks?.[identity]!==space)throw Error('existing identity namespace conflict');
   return space;
  }
  const occupied=new Set([...legacySpaces,...Object.values(map),...Object.keys(state.oneauthRetiredSpaces??{}),...Object.values(state.works).map(w=>w.space)]);
  let space;do{space='u-'+random().slice(0,20);}while(occupied.has(space));
  map[identity]=space;await save(state);return space;
 });
}
