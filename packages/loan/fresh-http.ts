import {createServer} from 'node:http';
import type {FreshJourney,FreshAction} from '../model/fresh-journey';
import {freshActions} from '../model/fresh-journey';
import {walletStages,type WalletRole,type WalletStage} from '../model/wallet-loan';
export type FreshRunner={snapshot:()=>FreshJourney;run:(action:FreshAction,signal:AbortSignal)=>Promise<void>;walletMode?:boolean;bindWallet?:(address:string,signature:string,role?:WalletRole)=>Promise<void>;attest?:(signal:AbortSignal)=>Promise<void>;reportWalletTx?:(stage:WalletStage,hash:`0x${string}`)=>Promise<void>;health?:()=>Promise<{cosigner:'online'|'offline';lender:'online'|'offline'}>};
export function freshServer(origin:string,runner:FreshRunner){
 const u=new URL(origin);if(u.origin!==origin||u.protocol!=='http:'||!['localhost','127.0.0.1'].includes(u.hostname))throw new Error('Pinned local origin required');
 let busy=false,failed=false,active:Promise<void>|undefined;const controller=new AbortController();
 const server=createServer(async(req,res)=>{
  const reply=(code:number,value:unknown)=>{res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));};
  if(!/^127\.0\.0\.1:\d+$/.test(req.headers.host??'')||req.headers.origin!==origin)return reply(403,{error:'Pinned local origin required'});
  res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
  if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Methods','GET,POST');res.setHeader('Access-Control-Allow-Headers','Content-Type');return reply(204,null);}
  if(req.method==='GET'&&req.url==='/status'){const health=runner.health?await runner.health():{cosigner:'offline',lender:'offline'};return reply(200,{version:1,mode:'isolated-live-loan',services:{client:'online',...health},check:{state:busy?'running':failed?'failed':'idle',stage:runner.snapshot().step},liveDepositsEnabled:false,independentOperators:false,loan:null,journey:runner.snapshot()});}
  if(req.method==='POST'&&req.url?.startsWith('/journey/wallet/')){
   if(!runner.walletMode||!runner.snapshot().actionsEnabled)return reply(403,{error:'Wallet borrowing is not enabled'});
   if(req.headers['content-type']!=='application/json')return reply(415,{error:'JSON required'});if(busy)return reply(409,{error:'Private journey operation in progress'});busy=true;
   try{
    let body='';for await(const bytes of req){body+=String(bytes);if(body.length>1024)throw new Error();}
    const v=JSON.parse(body),keys=Object.keys(v??{}).sort().join(',');if(!v||Array.isArray(v)||v.session!==runner.snapshot().session)throw new Error();
    if(req.url==='/journey/wallet/bind'){
     if(keys!=='address,role,session,signature'||!['borrower','lender'].includes(v.role)||typeof v.address!=='string'||typeof v.signature!=='string')throw new Error();
     await runner.bindWallet!(v.address,v.signature,v.role);busy=false;return reply(200,{state:'bound'});
    }
    let work:Promise<void>;
    if(req.url==='/journey/wallet/attest'){if(keys!=='session')throw new Error();work=runner.attest!(controller.signal);}
    else if(req.url==='/journey/wallet/report'){if(keys!=='hash,session,stage'||!walletStages.includes(v.stage)||typeof v.hash!=='string'||!/^0x[a-f0-9]{64}$/i.test(v.hash))throw new Error();work=runner.reportWalletTx!(v.stage,v.hash);}
    else throw new Error();
    failed=false;reply(202,{state:'running'});active=work.catch(()=>{failed=true;}).finally(()=>{busy=false;});return;
   }catch{busy=false;return reply(400,{error:'Invalid wallet request'});}
  }
  if(req.method!=='POST'||req.url!=='/journey/action')return reply(404,{error:'Unknown private journey operation'});
  if(req.headers['content-type']!=='application/json')return reply(415,{error:'JSON required'});if(busy)return reply(409,{error:'Private journey operation in progress'});busy=true;
  try{
   let body='';for await(const bytes of req){body+=String(bytes);if(body.length>1024)throw new Error();}
   const v=JSON.parse(body);if(!v||Array.isArray(v)||Object.keys(v).sort().join(',')!=='action,confirmation,session'||v.session!==runner.snapshot().session||v.confirmation!=='ISOLATED_TESTNET_LOAN'||!freshActions.includes(v.action))throw new Error();
   if(v.action!=='refresh'&&!runner.snapshot().actionsEnabled){busy=false;return reply(403,{error:'Private journey is read-only'});}
   failed=false;reply(202,{state:'running'});active=runner.run(v.action,controller.signal).catch(()=>{failed=true;}).finally(()=>{busy=false;});
  }catch{busy=false;reply(400,{error:'Invalid pinned private journey request'});}
 });
 server.once('close',()=>controller.abort());return {server,drain:async()=>{controller.abort();await active;}};
}
