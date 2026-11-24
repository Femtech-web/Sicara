/** Same-host enrolled lending test. Public intake and consumer onboarding stay separate. */
import {join,resolve} from 'node:path';
import {privateRead,openVault} from '../../../packages/custody/companion-vault';
import {prepareEnrolledTest,standardMinimumZats,readEnrolledSetup,startEnrolledActors,actorAction} from '../../../packages/loan/enrolled-test-setup';
import {enrolledBackend} from '../../../packages/loan/enrolled-backend';
import {freshJourney} from '../../../packages/loan/fresh-journey';
import {freshServer} from '../../../packages/loan/fresh-http';
import {listen,close} from '../../../packages/shared/http';
import {reviewEnrolledDeposit,approveEnrolledDeposit,reviewEnrolledSigning,approveEnrolledSigning} from '../../../packages/signing/enrolled-approval';
import {confirmLocal} from '../../../packages/shared/local-prompt';
import {claimOperations} from '../../../packages/signing/sign-job';
import type {ClaimOperations} from '../../../packages/loan/fresh-journey';
async function main(){
 const root=resolve(import.meta.dirname,'../../..'),args=process.argv.slice(2),allow=args.includes('--allow-test-actions'),testApprove=args.includes('--approve-isolated-test'),myLender=args.includes('--my-wallets'),myWallet=myLender||args.includes('--my-wallet'),[action,name,purpose]=args.filter(v=>!['--allow-test-actions','--approve-isolated-test','--my-wallet','--my-wallets'].includes(v));
 if(!['prepare','start','approve'].includes(action)||!/^[a-z0-9-]{1,48}$/.test(name??''))throw new Error('Use prepare/start/approve NAME [deposit/default/return]');
 if(action==='prepare'){if(purpose||testApprove)throw new Error('Invalid preparation');console.log(JSON.stringify(await prepareEnrolledTest(root,name,myWallet?standardMinimumZats:undefined)));return;}
 const setup=await readEnrolledSetup(root,name);
 let stop:()=>Promise<void>=async()=>{};
 if(action==='approve'){
  const online=await Promise.all((['client','cosigner','lender'] as const).map(async role=>{try{const c=JSON.parse((await privateRead(join(setup.profiles[role],'actor.json'))).toString()),r=await fetch(`http://127.0.0.1:${c.port}/health`,{headers:{Authorization:`Bearer ${c.token}`},signal:AbortSignal.timeout(1500)}),v=await r.json();return r.ok&&v.role===role&&v.session===setup.session;}catch{return false;}}));
  if(online.some(Boolean)&&!online.every(Boolean))throw new Error('Partial signing service availability');
  if(!online.every(Boolean))stop=await startEnrolledActors(root,setup);
 }else stop=await startEnrolledActors(root,setup);
 const vault=setup.profiles.client,password=await privateRead(join(vault,'isolated-test-password')),identity=await openVault(vault,password).catch(async(error:unknown)=>{await stop();throw error;}).finally(()=>password.fill(0));
 const home=join(vault,'loans',setup.session,'custody'),binary=join(root,'.local/native-target/release/sicara-native');
 try{
  if(action==='approve'){
   if(!['deposit','default','return','refund'].includes(purpose))throw new Error('Explicit approval purpose required');
   if(purpose==='deposit'){const review=await reviewEnrolledDeposit(root,home,binary,identity);console.log(JSON.stringify(review));if(!testApprove)await confirmLocal('Approve this exact isolated test deposit. Type DEPOSIT: ','DEPOSIT');await approveEnrolledDeposit(root,home,binary,identity,String(review.packetHash));}
   else{const signingHome=purpose==='refund'?join(vault,'loans',setup.session,'escrow'):home,bundle=JSON.parse((await privateRead(join(root,'.local/loan-journeys',name,'exchange',purpose+'.json'),200000)).toString());if(purpose!=='refund')for(const role of ['cosigner','lender'] as const)await actorAction(root,setup,role,'import-live-job',{enrollment:setup.enrollments.custody,bundle});const review=await reviewEnrolledSigning(signingHome,binary,identity,String(bundle.job.id));console.log(JSON.stringify(review.output));if(!testApprove)await confirmLocal('Approve this exact isolated shared-signing transaction. Type APPROVE: ','APPROVE');await approveEnrolledSigning(signingHome,vault,binary,identity,String(bundle.job.id),String(bundle.job.digest));}
   console.log(JSON.stringify({state:'exact-transaction-locally-approved',session:setup.session,publicDepositsEnabled:false}));return;
  }
  if(purpose||testApprove)throw new Error('Invalid journey start');
  const peers={} as Record<'client'|'cosigner'|'lender',{url:string;token:string}>;for(const role of ['client','cosigner','lender'] as const){const c=JSON.parse((await privateRead(join(setup.profiles[role],'actor.json'))).toString());peers[role]={url:`http://127.0.0.1:${c.port}`,token:c.token};}
  const journeyConfig=JSON.parse((await privateRead(join(root,'.local/loan-journeys',name,'config.json'))).toString()) as {minimumZats?:number};
  const exits:{claim:ClaimOperations;refund:ClaimOperations}|undefined=await (async()=>{
   const actors=await Promise.all((['client','cosigner','lender'] as const).map(async role=>JSON.parse((await privateRead(join(setup.profiles[role],'actor.json'))).toString()) as {escrowPort?:number;token:string}));
   if(actors.some(a=>!a.escrowPort))return undefined;
   const peer=(i:number)=>({url:`http://127.0.0.1:${actors[i].escrowPort}`,token:actors[i].token});
   return {claim:claimOperations(peer(2),peer(1)),refund:claimOperations(peer(0),peer(1),'testnet-escrow-paid')};
  })();
  const backend=await enrolledBackend({root,home,identity,name,minimumZats:journeyConfig.minimumZats,...peers}),runner=await freshJourney(root,name,allow,backend,{myWallet,myLender,...exits}),http=freshServer('http://127.0.0.1:3000',{...runner,health:backend.health});
  try{await listen(http.server,43120);console.log(JSON.stringify({state:'enrolled-journey-listening',session:setup.session,name,publicDepositsEnabled:false}));await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});}finally{await close(http.server);await http.drain();}
 }finally{identity.destroy();await stop();}
}
void main().catch(e=>{const message=e instanceof Error?e.message:'';console.error(message.startsWith('Isolated actor rejected ')?message:'Enrolled journey stopped. Preserve all state and inspect the same session.');process.exitCode=1;});
