/** Browser pairing grants onboarding status access only, never spending authority. */
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
export function localAppOrigin(value:string){
 const u=new URL(value);
 if(u.origin!==value||u.protocol!=='http:'||!['127.0.0.1','localhost'].includes(u.hostname)||u.username||u.password)throw new Error('Exact localhost app origin required');
 return value;
}
const digest=(value:string)=>createHash('sha256').update(value).digest();
export function pairingGate(origin:string,now:()=>number=Date.now){
 localAppOrigin(origin);
 const code=randomBytes(8).toString('hex').toUpperCase(),codeHash=digest(code),expiresAt=now()+300_000;
 let attempts=0,consumed=false,session:{hash:Buffer;expiresAt:number}|undefined;
 return {
  localCode:code,expiresAt,
  pair(candidate:string,requestOrigin:string){
   if(requestOrigin!==origin||consumed||now()>=expiresAt||attempts>=5)throw new Error('Pairing not available');
   attempts++;
   if(!/^[A-Fa-f0-9]{16}$/.test(candidate)||!timingSafeEqual(codeHash,digest(candidate.toUpperCase())))throw new Error('Pairing code rejected');
   const token=randomBytes(32).toString('hex');session={hash:digest(token),expiresAt:now()+1_800_000};consumed=true;
   return {token,expiresAt:session.expiresAt};
  },
  authorized(token:string,requestOrigin:string){return requestOrigin===origin&&!!session&&now()<session.expiresAt&&/^[a-f0-9]{64}$/.test(token)&&timingSafeEqual(session.hash,digest(token));},
  revoke(){session=undefined;},
 };
}
