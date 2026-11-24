import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {nativeRole,type RoundRequest} from '../signing/native-role';
import {VerificationUnavailable} from '../verification/chain-verification';
import {admitRole} from '../signing/role-admission';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
export type RoleName='client'|'cosigner'|'lender';
export type LocalMode='offline-fixture'|'testnet-paid-return'|'testnet-loan';
export type ServiceOptions={home:string;binary:string;mode:LocalMode;role:RoleName;token:string;rpc?:string};
function reply(res:ServerResponse,status:number,value:unknown){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));}
async function body(req:IncomingMessage){let text='';for await(const b of req){text+=String(b);if(Buffer.byteLength(text)>200_000)throw new Error('Body too large');}return JSON.parse(text) as unknown;}
function authorized(req:IncomingMessage,token:string){const actual=Buffer.from(req.headers.authorization??''),expected=Buffer.from(`Bearer ${token}`);return actual.length===expected.length&&timingSafeEqual(actual,expected);}
function hostAllowed(req:IncomingMessage){return /^127\.0\.0\.1:\d+$/.test(req.headers.host??'');}
export function roleServer(options:ServiceOptions){
 let busy=false;const controller=new AbortController();
 const server=createServer(async(req,res)=>{
  if(!hostAllowed(req)||req.headers.origin||!authorized(req,options.token))return reply(res,403,{error:'Role access denied'});
  if(req.method==='GET'&&req.url==='/health')return reply(res,200,{role:options.role,mode:options.mode,independentOperators:false});
  if(req.method!=='POST'||req.url!=='/round')return reply(res,404,{error:'Unknown role operation'});
  if(req.headers['content-type']!=='application/json')return reply(res,415,{error:'JSON required'});
  if(busy)return reply(res,409,{error:'Signing operation in progress'});busy=true;
  let stage='request';try{
   const data=await body(req) as Record<string,unknown>;
   if(!data||Array.isArray(data)||Object.keys(data).some(k=>!['action','job','package','partner','commitments','shares'].includes(k))||!['commit','package','share','finish','transparent'].includes(String(data.action))||typeof data.job!=='string'||!/^[a-f0-9]{32}$/.test(data.job))return reply(res,400,{error:'Invalid signing request'});
   const hex=(v:unknown)=>typeof v==='string'&&v.length>0&&v.length<=150_000&&/^[a-f0-9]+$/.test(v);
   const map=(v:unknown)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.entries(v).length===2&&Object.entries(v).every(([k,value])=>hex(k)&&hex(value));
   if((['share','finish'].includes(String(data.action))?!hex(data.package):data.package!==undefined)||(data.action==='package'?!map(data.commitments):data.commitments!==undefined)||(data.action==='finish'?!map(data.shares):data.shares!==undefined))return reply(res,400,{error:'Invalid signing payload'});
   const partner=data.partner??'cosigner';
   if(partner!=='cosigner'&&partner!=='lender')return reply(res,400,{error:'Invalid return partner'});
   if(data.action==='transparent'&&options.role!=='lender')return reply(res,400,{error:'Wrong transparent signer'});
   const job=JSON.parse(await readFile(join(options.home,'jobs',`${data.job}.json`),'utf8'));
   const primary=options.role==='client'||options.role==='lender'&&job.mode==='testnet-escrow-unpaid';
   if(partner!==options.role&&!(primary&&partner==='cosigner'))return reply(res,400,{error:'Wrong return partner'});
   if(['package','finish'].includes(String(data.action))&&!primary)return reply(res,400,{error:'Wrong primary signer'});
   stage='admission';const admission=await admitRole(options.home,data.job,options.binary,options.rpc,partner); 
   stage='native-round';
   const result=await nativeRole(options.binary,options.home,{action:data.action as RoundRequest['action'],job:data.job,partner,...(data.package?{package:data.package as string}:{}),...(data.commitments?{commitments:data.commitments as Record<string,string>}:{}),...(data.shares?{shares:data.shares as Record<string,string>}:{}),...(admission?{admission}:{})},controller.signal);
   return reply(res,200,result);
  }catch(e){if(e instanceof VerificationUnavailable)return reply(res,503,{error:'Zcash verification temporarily unavailable; preserve the same loan.',stage:'verification-unavailable'});return reply(res,422,{error:'Signing admission rejected; preserve existing session',stage});}finally{busy=false;}
 });
 server.once('close',()=>controller.abort());return server;
}
export type ClientOptions={home:string;binary:string;mode:LocalMode;job:string;origin:string;cosigner:{url:string;token:string};lender:{url:string;token:string};rpc?:string};
type Check={state:'idle'|'running'|'passed'|'failed';stage:string;txid?:string};
async function peer(url:string,token:string,path:string,data?:RoundRequest){
 const u=new URL(url);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.username||u.password||u.search||u.hash||u.pathname!=='/')throw new Error('Unpinned role endpoint');
 const response=await fetch(new URL(path,url),{method:data?'POST':'GET',headers:{Authorization:`Bearer ${token}`,...(data?{'Content-Type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{}),signal:AbortSignal.timeout(data?65_000:2000),redirect:'error'});
 if(!response.ok)throw new Error('Role unavailable or rejected');const bytes=await response.text();if(bytes.length>200_000)throw new Error('Oversized role reply');return JSON.parse(bytes) as Record<string,unknown>;
}
export function clientServer(options:ClientOptions){
 const parsed=new URL(options.origin);if(!['127.0.0.1','localhost'].includes(parsed.hostname)||parsed.protocol!=='http:'||parsed.origin!==options.origin)throw new Error('Local app origin required');
 let check:Check={state:'idle',stage:'Ready for an offline signing check'};let busy=false;const controller=new AbortController();
 const server=createServer(async(req,res)=>{
  if(!hostAllowed(req)||req.headers.origin!==options.origin)return reply(res,403,{error:'Local app origin required'});
  res.setHeader('Access-Control-Allow-Origin',options.origin);res.setHeader('Vary','Origin');
  if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Methods','GET,POST');res.setHeader('Access-Control-Allow-Headers','Content-Type');return reply(res,204,null);}
  if(req.method==='GET'&&req.url==='/status'){
   const health=await Promise.allSettled([peer(options.cosigner.url,options.cosigner.token,'/health'),peer(options.lender.url,options.lender.token,'/health')]);
   const valid=(result:typeof health[number],role:string)=>result.status==='fulfilled'&&result.value.role===role&&result.value.mode===options.mode;
   return reply(res,200,{version:1,mode:options.mode,services:{client:'online',cosigner:valid(health[0],'cosigner')?'online':'offline',lender:valid(health[1],'lender')?'online':'offline'},check,liveDepositsEnabled:false,independentOperators:false,loan:null});
  }
  if(req.method!=='POST'||!['/self-check','/self-check/backup','/return/sign'].includes(req.url??''))return reply(res,404,{error:'Unknown private client operation'});
  const live=req.url==='/return/sign';
  if(live?options.mode!=='testnet-paid-return':options.mode!=='offline-fixture')return reply(res,403,{error:'Signing operation does not match the configured mode'});
  if(req.headers['content-type']!=='application/json')return reply(res,415,{error:'JSON required'});
  if(busy)return reply(res,409,{error:'Signing check already running'});busy=true;check={state:'running',stage:'Checking the co-signer'};
  const partner=req.url==='/self-check/backup'?'lender':'cosigner';const remote=options[partner];
  try{
   const input=await body(req);if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length)throw new Error('No caller signing parameters allowed');
   const health=await peer(remote.url,remote.token,'/health');if(health.role!==partner||health.mode!==options.mode)throw new Error('Wrong signing service');
   const call=async(r:RoundRequest)=>{const admission=live?await admitRole(options.home,r.job,options.binary,options.rpc,partner):undefined;return nativeRole(options.binary,options.home,{...r,partner,...(admission?{admission}:{})},controller.signal);};
   const job=options.job;check={state:'running',stage:'Reserving separate signing nonces'};
   const client=await call({action:'commit',job}),cosigner=await peer(remote.url,remote.token,'/round',{action:'commit',job,partner});
   if(typeof client.signer!=='string'||typeof cosigner.signer!=='string'||typeof client.commitment!=='string'||typeof cosigner.commitment!=='string'||client.signer===cosigner.signer)throw new Error('Invalid signing participants');
   const p=await call({action:'package',job,commitments:{[client.signer]:client.commitment,[cosigner.signer]:cosigner.commitment}});if(typeof p.package!=='string')throw new Error('Missing signing package');
   check={state:'running',stage:'Collecting verified signing shares'};
   const left=await call({action:'share',job,package:p.package}),right=await peer(remote.url,remote.token,'/round',{action:'share',job,partner,package:p.package});
   if(typeof left.share!=='string'||typeof right.share!=='string')throw new Error('Missing signing shares');
   check={state:'running',stage:'Verifying the complete shielded transaction'};
   const finished=await call({action:'finish',job,package:p.package,shares:{[client.signer]:left.share,[cosigner.signer]:right.share}});
   if(finished.transactionVerified!==true||finished.broadcastEnabled!==false||finished.scope!==options.mode||typeof finished.txid!=='string')throw new Error('Unverified signing result');
   check={state:'passed',stage:live?'Paid return signed and verified. Nothing broadcast.':'Offline transaction verified. Nothing broadcast.',txid:finished.txid};return reply(res,200,{check});
  }catch{check={state:'failed',stage:'Signing check stopped. Preserve the session and retry the same request.'};return reply(res,422,{error:check.stage});}finally{busy=false;}
 });server.once('close',()=>controller.abort());return server;
}
