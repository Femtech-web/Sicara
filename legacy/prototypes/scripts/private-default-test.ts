/** Staged valueless test. No source-wallet funding, public intake or key output. */
import {readFile,mkdir,open,rmdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {loanNative} from '../../../packages/signing/loan-native';
import {freshJourney} from '../../../packages/loan/fresh-journey';
import {admitUnpaid} from '../../../packages/signing/unpaid-admission';
import {admitBackup} from '../../../packages/signing/backup-admission';
import {CommonCeilingSettlementVerifier} from '../../../packages/verification/lock-settlement';
import {nativeLockEffects} from '../../../packages/verification/lock-effects';
async function save(path:string,v:unknown){const f=await open(path,'wx',0o600);try{await f.writeFile(JSON.stringify(v));await f.sync();}finally{await f.close();}}
async function main(){
 const [action,name,...extra]=process.argv.slice(2);if(!['prepare','prepare-paid','fund','refresh','deposit','borrow','repay','settle','withdraw','reconcile-preparation','resolve','transition','prepare-claim','sign-claim','claim','confirm','status'].includes(action??'')||!/^[a-z0-9-]{1,48}$/.test(name??'')||extra.length)throw new Error('Use ACTION NAME');
 const root=resolve(import.meta.dirname,'../../..'),dir=join(root,'.local/loan-journeys',name),home=join(root,'.local/private-loans',name);
 if(action==='prepare'||action==='prepare-paid'){
  await mkdir(dir,{recursive:false,mode:0o700});const r=await loanNative(root,{action:'create'});if(typeof r.session!=='string'||!/^[a-f0-9]{32}$/.test(r.session))throw new Error('Invalid test session');
  for(const role of ['cosigner','lender']){await mkdir(join(home,role),{recursive:true,mode:0o700});await save(join(home,role,'http-token'),randomBytes(32).toString('hex'));}
  const paid=action==='prepare-paid';
  await save(join(dir,'config.json'),{name,session:r.session,mode:'isolated-client-test',trustedSetup:'same-host-only',publicDepositsEnabled:false,fundingPlan:paid?'paid-backup-recycle':'returned-service-test',testPurpose:paid?'paid-backup-separate-service-test':'unpaid-separate-service-test'});console.log(JSON.stringify({session:r.session,state:'not-funded',publicDepositsEnabled:false}));return;
 }
 const config=JSON.parse(await readFile(join(dir,'config.json'),'utf8'));const paid=config.testPurpose==='paid-backup-separate-service-test',outcome=paid?'paid':'unpaid',prefix=paid?'backup':'unpaid';if(config.testPurpose!==(paid?'paid-backup-separate-service-test':'unpaid-separate-service-test')||config.fundingPlan!==(paid?'paid-backup-recycle':'returned-service-test')||!/^[a-f0-9]{32}$/.test(config.session)||!paid&&['repay','settle','withdraw'].includes(action))throw new Error('Wrong test');
 const session=config.session,source=join(root,'.local/isolated-live',session),rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;if(!rpc)throw new Error('Settlement RPC missing');
 const lock=join(dir,'running.lock');await mkdir(lock,{mode:0o700});const children:ReturnType<typeof spawn>[]=[];const controller=new AbortController();const stop=()=>controller.abort();process.once('SIGINT',stop);process.once('SIGTERM',stop);
 const native=(a:string,sending=false,extra:Record<string,string>={})=>loanNative(root,{action:a,session,scenario:'default',...extra},sending,controller.signal);
 const run=(args:string[],cwd:string,env:NodeJS.ProcessEnv=process.env)=>new Promise<void>((done,reject)=>{
  const child=spawn('pnpm',args,{cwd,env,detached:true,stdio:['ignore','pipe','ignore']});let bytes=0;
  const halt=()=>{if(child.pid)try{process.kill(-child.pid,'SIGTERM');}catch{/* Already exited. */}};const timer=setTimeout(halt,240000);controller.signal.addEventListener('abort',halt,{once:true});child.stdout.on('data',b=>{bytes+=b.length;if(bytes>100000)halt();});child.once('error',()=>reject(new Error('Test child unavailable')));child.once('close',code=>{clearTimeout(timer);controller.signal.removeEventListener('abort',halt);if(code===0&&!controller.signal.aborted)done();else reject(new Error('Test stage stopped'));});
 });
 try{
  if(['fund','refresh','deposit','borrow','repay','settle','reconcile-preparation'].includes(action)){
   if(action==='borrow')for(const [role,port] of [['cosigner','43121'],['lender','43122']]){
    const child=spawn(process.execPath,['--import','tsx',join(root,'legacy/prototypes/scripts/private-role.ts'),name,role,port],{cwd:root,env:{PATH:process.env.PATH,NODE_ENV:'development',SICARA_SEPOLIA_RPC_URL:rpc},stdio:'ignore'});children.push(child);let ready=false;const token=JSON.parse(await readFile(join(home,role,'http-token'),'utf8'));
    for(let i=0;i<30&&!ready;i++){if(child.exitCode!==null||child.signalCode!==null||controller.signal.aborted)throw new Error('Role stopped');try{const r=await fetch(`http://127.0.0.1:${port}/health`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(500)});const v=await r.json();ready=v.role===role&&v.mode==='testnet-loan';}catch{/* Bounded startup. */}if(!ready)await new Promise(done=>setTimeout(done,100));}if(!ready)throw new Error('Role unavailable');
   }
   const journey=await freshJourney(root,name,true);const command=action==='fund'?'fund-wallet':action==='borrow'&&journey.snapshot().phase==='blocked'?'resume-borrow':action;
   await journey.run(command as 'fund-wallet'|'refresh'|'deposit'|'borrow'|'resume-borrow'|'reconcile-preparation'|'repay'|'settle',controller.signal);console.log(JSON.stringify(journey.snapshot()));return;
  }
  if(action==='resolve'){await run(['exec','hardhat','run','scripts/private-lock-loan.ts','--network','sepolia'],join(root,'contracts'),{...process.env,SICARA_ISOLATED_SESSION:session,SICARA_ISOLATED_SCENARIO:'default',SICARA_ISOLATED_STEP:'resolve'});}
  const admit=(a:'transition'|'broadcast')=>paid?admitBackup(source,session,'default',a==='transition'?'backup-transition':'backup-broadcast',new CommonCeilingSettlementVerifier(rpc),nativeLockEffects(join(root,'.local/native-target/release/sicara-native'))):admitUnpaid(source,session,'default',a==='transition'?'unpaid-transition':'unpaid-broadcast',new CommonCeilingSettlementVerifier(rpc),nativeLockEffects(join(root,'.local/native-target/release/sicara-native')));
  if(action==='transition'){await native(`${prefix}-audit`);const token=await admit('transition');await native(`${prefix}-transition`,true,{admission:token});}
  if(action==='prepare-claim'){
   await native(`${prefix}-prepare`);await run(['exec','tsx','legacy/prototypes/scripts/private-escrow.ts','prepare',session,'default',name,outcome],root,{PATH:process.env.PATH,NODE_ENV:'development'});
  }
  if(action==='sign-claim'){
   await run(['exec','tsx','legacy/prototypes/scripts/private-escrow.ts','sign',session,'default',name,outcome],root,{PATH:process.env.PATH,NODE_ENV:'development',SICARA_SEPOLIA_RPC_URL:rpc});
   await native(`${prefix}-service-import`,false,{source:name});
  }
  if(action==='claim'){
   // Refuse any legacy all-role signing route. Only import of service output is permitted.
   const manifest=JSON.parse(await readFile(join(home,`escrow/${outcome}-job.json`),'utf8'));await readFile(join(home,paid?'escrow/client':'escrow/lender',`finished-${manifest.job}.bin`));
   await native(`${prefix}-service-import`,false,{source:name});const token=await admit('broadcast');await native(`${prefix}-broadcast`,true,{admission:token});
  }
  if(action==='withdraw'){await native('backup-confirm');await run(['exec','hardhat','run','scripts/private-lock-loan.ts','--network','sepolia'],join(root,'contracts'),{...process.env,SICARA_ISOLATED_SESSION:session,SICARA_ISOLATED_SCENARIO:'default',SICARA_ISOLATED_STEP:'withdraw'});}
  if(action==='status')console.log(JSON.stringify(await native(`${prefix}-status`)));
  else if(action==='confirm')console.log(JSON.stringify(await native(`${prefix}-confirm`)));
  else console.log(JSON.stringify({session,stage:action,state:'verified',publicDepositsEnabled:false,independentOperators:false}));
 }finally{controller.abort();process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);for(const child of children){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await new Promise<void>(done=>{if(child.exitCode!==null||child.signalCode!==null)done();else child.once('close',()=>done());});}await rmdir(lock);}
}
void main().catch(()=>{console.error('Separate-service funded test stopped. Preserve this session, exact transactions and nonce journals; no replacement or automatic funding.');process.exitCode=1;});
