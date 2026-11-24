import {createServer} from 'node:http';
import type {RecoveryRunner} from './live-loan';
import {recoveryActions,type RecoveryAction} from '../../../packages/model/live-loan';
/** Browser receives public status only; the configured loan cannot be substituted. */
export function recoveryServer(origin:string,runner:RecoveryRunner){
 const u=new URL(origin);
 if(!['127.0.0.1','localhost'].includes(u.hostname)||u.protocol!=='http:'||u.origin!==origin)throw new Error('Local app origin required');
 let busy=false,error=false;const controller=new AbortController();
 const server=createServer(async(req,res)=>{
  const reply=(code:number,data:unknown)=>{res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
  if(!/^127\.0\.0\.1:\d+$/.test(req.headers.host??'')||req.headers.origin!==origin)return reply(403,{error:'Local origin required'});
  res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
  if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Methods','GET,POST');res.setHeader('Access-Control-Allow-Headers','Content-Type');return reply(204,null);}
  if(req.method==='GET'&&req.url==='/status')return reply(200,{version:1,mode:'isolated-live-recovery',services:{client:'online',cosigner:'offline',lender:'offline'},check:{state:busy?'running':error?'failed':'idle',stage:busy?'Checking the pinned test loan…':error?'Recovery stopped. Refresh the same session before retrying.':'Same-host test runner; separate signing services are not connected.'},liveDepositsEnabled:false,independentOperators:false,loan:runner.snapshot()});
  if(req.method!=='POST'||req.url!=='/loan/action')return reply(404,{error:'Unknown operation'});
  if(req.headers['content-type']!=='application/json')return reply(415,{error:'JSON required'});
  if(busy)return reply(409,{error:'Recovery operation in progress'});
  // Reserve before reading the body; overlapping requests cannot enter together.
  busy=true;
  try{
   let bytes='';for await(const b of req){bytes+=String(b);if(bytes.length>1024)throw new Error();}
   const data=JSON.parse(bytes);
   if(!data||Array.isArray(data)||Object.keys(data).sort().join(',')!=='action,confirmation,session'||!recoveryActions.includes(data.action)||data.session!==runner.snapshot().session||data.confirmation!=='ISOLATED_TESTNET_RECOVERY')throw new Error();
   if(data.action!=='refresh'&&!runner.snapshot().actionsEnabled){busy=false;return reply(403,{error:'Actions disabled for this runner'});}
   error=false;reply(202,{state:'running'});
   try{await runner.run(data.action as RecoveryAction,controller.signal);}catch{error=true;}finally{busy=false;}
  }catch{busy=false;reply(400,{error:'Invalid pinned recovery request'});}
 });
 server.once('close',()=>controller.abort());return server;
}
