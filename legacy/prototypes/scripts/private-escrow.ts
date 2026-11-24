/** Explicit role-service recovery signing. Never broadcasts. */
import {readFile,mkdir,rmdir,readdir,access,open} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {spawn} from 'node:child_process';
import {signEscrowJob} from '../../../packages/signing/sign-job';
let phase='setup';
async function main(){
 const [action,session,scenario,name,outcome,...extra]=process.argv.slice(2);
 if(!['prepare','sign','offline-check'].includes(action??'')||!/^[a-f0-9]{32}$/.test(session??'')||!['default','release','recovery'].includes(scenario??'')||!/^[a-z0-9-]{1,48}$/.test(name??'')||!['paid','unpaid'].includes(outcome??'')||extra.length)throw new Error('Use prepare/sign/offline-check SESSION SCENARIO NAME paid/unpaid');
 const root=resolve(import.meta.dirname,'../../..');
 if(action==='prepare'){const {provisionEscrow}=await import('../services/provision-escrow');console.log(JSON.stringify(await provisionEscrow(root,session,scenario,name,outcome as 'paid'|'unpaid')));return;}
 const rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;if(!rpc)throw new Error('Read-only settlement RPC required');
 const home=join(root,'.local/private-loans',name,'escrow'),m=JSON.parse(await readFile(join(home,`${outcome}-job.json`),'utf8'));if(m.session!==session||m.scenario!==scenario||m.mode!==`testnet-escrow-${outcome}`||m.primary!==(outcome==='paid'?'client':'lender'))throw new Error('Recovery manifest mismatch');
 const lock=join(home,'running.lock');await mkdir(lock,{mode:0o700});const children:ReturnType<typeof spawn>[]=[];const controller=new AbortController();const stop=()=>controller.abort();process.once('SIGTERM',stop);process.once('SIGINT',stop);
 try{
  if(action==='offline-check'){
   // Do not stop an unrelated service or accidentally treat it as the absent peer.
   let occupied=false;try{await fetch('http://127.0.0.1:43124/health',{signal:AbortSignal.timeout(1000)});occupied=true;}catch{/* The test requires no co-signer listener. */}if(occupied)throw new Error('Co-signer port must be free');
   try{await access(join(home,m.primary,`finished-${m.job}.bin`));throw new Error('Already signed; outage test must precede completion');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  }
  for(const role of action==='offline-check'?[m.primary]:[m.primary,'cosigner']){
   const child=spawn(process.execPath,['--import','tsx',join(root,'legacy/prototypes/scripts/private-escrow-role.ts'),name,role],{cwd:root,env:{PATH:process.env.PATH,NODE_ENV:'development',SICARA_SEPOLIA_RPC_URL:rpc},stdio:'ignore'});children.push(child);
   const token=JSON.parse(await readFile(join(home,role,'http-token'),'utf8')),port=role==='client'?43123:role==='cosigner'?43124:43125;
   let ready=false;for(let i=0;i<30&&!ready;i++){if(controller.signal.aborted||child.exitCode!==null||child.signalCode!==null)throw new Error('Role stopped');try{const r=await fetch(`http://127.0.0.1:${port}/health`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(500)});const v=await r.json();ready=v.role===role&&v.mode==='testnet-loan';}catch{/* Bounded startup only. */}if(!ready)await new Promise(done=>setTimeout(done,100));}if(!ready)throw new Error('Role unavailable');
  }
  const peer=async(role:string)=>({url:`http://127.0.0.1:${role==='client'?43123:role==='cosigner'?43124:43125}`,token:JSON.parse(await readFile(join(home,role,'http-token'),'utf8'))});
  const options={job:m.job,mode:m.mode,primary:await peer(m.primary),cosigner:await peer('cosigner'),onStage:(stage:string)=>{phase=stage;}};
  if(action==='offline-check'){
   let rejected=false;try{await signEscrowJob(options,controller.signal);}catch{rejected=true;}
   if(!rejected||(await readdir(join(home,m.primary,'rounds',m.job,'cosigner'))).length===0)throw new Error('Outage did not reach the durable primary nonce');
   try{await access(join(home,m.primary,`finished-${m.job}.bin`));throw new Error('Missing co-signer unexpectedly completed signing');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
   const evidence={session,scenario,job:m.job,mode:m.mode,state:'cosigner-offline-rejected-after-primary-reservation',broadcastEnabled:false,publicDepositsEnabled:false,independentOperators:false};
   const f=await open(join(home,`${outcome}-offline-check.json`),'wx',0o600);try{await f.writeFile(JSON.stringify(evidence));await f.sync();}finally{await f.close();}console.log(JSON.stringify(evidence));return;
  }
  const result=await signEscrowJob(options,controller.signal);console.log(JSON.stringify({...result,session,scenario,publicDepositsEnabled:false,independentOperators:false}));
 }finally{controller.abort();process.removeListener('SIGTERM',stop);process.removeListener('SIGINT',stop);for(const child of children){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await new Promise<void>(done=>{if(child.exitCode!==null||child.signalCode!==null)done();else child.once('close',()=>done());});}await rmdir(lock);}
}
void main().catch((error:unknown)=>{const reason=error instanceof Error&&/^Role rejected signing \(\d{3}, (request|admission|native-round|unavailable)\)$/.test(error.message)?` ${error.message}.`:'';console.error(`Separate recovery signing stopped at ${phase}.${reason} Preserve exact proposals and nonce journals.`);process.exitCode=1;});
