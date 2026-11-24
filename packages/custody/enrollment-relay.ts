/** Mailbox for enrollment packets between separate machines. Everything it holds is public
 * or encrypted to one participant, and a swapped roster shows up in the code people compare. */
import {createServer} from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
export type Relay={put:(key:string,value:unknown)=>Promise<void>;get:(key:string)=>Promise<unknown|null>};
const validKey=(k:string)=>/^[a-z0-9-]+(\/[a-z0-9-]+){0,2}$/.test(k)&&k.length<=64;
export function relayServer(token:string){
 if(!/^[a-f0-9]{64}$/.test(token))throw new Error('A 256-bit relay token is required');
 const store=new Map<string,string>(),expected=Buffer.from(`Bearer ${token}`);
 const server=createServer(async(req,res)=>{
  const reply=(status:number,value:unknown)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  const actual=Buffer.from(req.headers.authorization??'');
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected))return reply(403,{error:'Relay access denied'});
  const key=(req.url??'').replace(/^\/box\//,'');if(!req.url?.startsWith('/box/')||!validKey(key))return reply(404,{error:'Unknown relay path'});
  if(req.method==='GET'){const v=store.get(key);return v===undefined?reply(404,{error:'Not yet'}):reply(200,JSON.parse(v));}
  if(req.method!=='PUT')return reply(405,{error:'Unsupported'});
  let body='';for await(const b of req){body+=b;if(body.length>256_000)return reply(413,{error:'Too large'});}
  // First write wins: a repeat is harmless, a change is refused.
  const old=store.get(key);if(old!==undefined&&old!==body)return reply(409,{error:'Already set'});
  if(old===undefined&&store.size>=500)return reply(507,{error:'Relay full'});
  try{JSON.parse(body);}catch{return reply(400,{error:'JSON required'});}
  store.set(key,body);return reply(200,{stored:true});
 });
 return {server,keys:()=>[...store.keys()],values:()=>[...store.values()]};
}
export const newRelayToken=()=>randomBytes(32).toString('hex');
export type Invite={url:string;token:string;loan:string};
export const encodeInvite=(i:Invite)=>Buffer.from(JSON.stringify(i)).toString('base64url');
export function decodeInvite(code:string):Invite{
 const i=JSON.parse(Buffer.from(code,'base64url').toString()) as Invite,u=new URL(i.url);
 if(Object.keys(i).sort().join(',')!=='loan,token,url'||!/^[a-f0-9]{32}$/.test(i.loan)||!/^[a-f0-9]{64}$/.test(i.token)||u.username||u.password||!(u.protocol==='https:'||u.protocol==='http:'&&u.hostname==='127.0.0.1'))throw new Error('Invalid invite');
 return i;
}
export function relayClient(i:Pick<Invite,'url'|'token'>):Relay{
 const call=(key:string,init:RequestInit={})=>{if(!validKey(key))throw new Error('Invalid relay key');return fetch(new URL(`/box/${key}`,i.url),{...init,headers:{Authorization:`Bearer ${i.token}`,...(init.headers??{})},signal:AbortSignal.timeout(15_000),redirect:'error'});};
 return {
  async put(key,value){const r=await call(key,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});if(!r.ok)throw new Error(`Relay refused ${key}`);},
  async get(key){const r=await call(key);if(r.status===404)return null;if(!r.ok)throw new Error('Relay unavailable');return r.json();},
 };
}
