/** A real participant's loan, from their own client vault after private:join. The signing
 * services are their peers' own processes, reached through the tunnels join listed. */
import {execFile} from 'node:child_process';
import {readdir} from 'node:fs/promises';
import {promisify} from 'node:util';
import {join,resolve} from 'node:path';
import {openVault,privateDirectory,privateRead,privateSave} from '../packages/custody/companion-vault';
import {enrolledBackend} from '../packages/loan/enrolled-backend';
import {reconcileInterrupted} from '../packages/custody/loan-journal';
import {reviewEnrolledDeposit,approveEnrolledDeposit,reviewEnrolledSigning,approveEnrolledSigning} from '../packages/signing/enrolled-approval';
import {standardMinimumZats} from '../packages/loan/enrolled-test-setup';
import {defaultPorts} from '../packages/participant/enrollment-join';
import {roles} from '../packages/custody/enrollment';
import {freshJourney} from '../packages/loan/fresh-journey';
import {freshServer} from '../packages/loan/fresh-http';
import {listen,close} from '../packages/shared/http';
import {claimOperations} from '../packages/signing/sign-job';
import {hiddenPassword,confirmLocal} from '../packages/shared/local-prompt';
import {assertIntakeOpen,liveReadinessDeps} from '../packages/loan/readiness';
const root=resolve(import.meta.dirname,'..'),binary=join(root,'.local/native-target/release/sicara-native');
async function main(){
 const args=process.argv.slice(2),acceptance=args.includes('--acceptance-test'),shortMaturity=args.includes('--short-maturity'),[action,profile,purpose,...extra]=args.filter(a=>a!=='--acceptance-test'&&a!=='--short-maturity');
 if(extra.length||!['start','approve'].includes(action)||!/^[a-z0-9-]{1,48}$/.test(profile??'')||action==='approve'&&!['deposit','default','return','refund'].includes(purpose??'')||action==='start'&&purpose||acceptance&&action!=='start'||shortMaturity&&!acceptance)throw new Error('Use private:run start PROFILE [--acceptance-test [--short-maturity]], or private:run approve PROFILE deposit|default|return|refund');
 const vault=join(root,'.local/companion',profile),loans=await readdir(join(vault,'loans'));if(loans.length!==1||!/^[a-f0-9]{32}$/.test(loans[0]))throw new Error('Exactly one joined loan is required');
 const loan=loans[0],home=join(vault,'loans',loan,'custody'),password=await hiddenPassword('Unlock your client vault locally: ');
 let identity:Awaited<ReturnType<typeof openVault>>;try{identity=await openVault(vault,password);}finally{password.fill(0);}
 try{
  for(const part of ['custody','escrow'])await reconcileInterrupted(join(vault,'loans',loan,part),identity).catch(()=>{});
  if(action==='approve'){
   if(purpose==='deposit'){const review=await reviewEnrolledDeposit(root,home,binary,identity);console.log(JSON.stringify(review));await confirmLocal('Approve this exact deposit. Type DEPOSIT: ','DEPOSIT');await approveEnrolledDeposit(root,home,binary,identity,String(review.packetHash));return;}
   const signingHome=purpose==='refund'?join(vault,'loans',loan,'escrow'):home,bundle=JSON.parse((await privateRead(join(root,'.local/loan-journeys',profile,'exchange',purpose+'.json'),200000)).toString()),review=await reviewEnrolledSigning(signingHome,binary,identity,String(bundle.job.id));
   console.log(JSON.stringify(review.output));await confirmLocal(`Approve this exact ${purpose} transaction. Type ${purpose.toUpperCase()}: `,purpose.toUpperCase());await approveEnrolledSigning(signingHome,vault,binary,identity,String(bundle.job.id),String(bundle.job.digest));return;
  }
  const journey=join(root,'.local/loan-journeys',profile);await privateDirectory(join(root,'.local/loan-journeys'));await privateDirectory(journey);
  try{await privateSave(join(journey,'config.json'),JSON.stringify({name:profile,session:loan,mode:'isolated-enrolled-client-test',publicDepositsEnabled:false,minimumZats:standardMinimumZats,...(shortMaturity?{testPurpose:'unpaid-separate-service-test'}:{})}));}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
  const tokens=JSON.parse((await privateRead(join(vault,'loans',loan,'peers.json'))).toString()) as Record<'client'|'cosigner'|'lender',{token:string}>;
  const peer=(role:'client'|'cosigner'|'lender',base=defaultPorts.signing)=>({url:`http://127.0.0.1:${base+roles.indexOf(role)}`,token:tokens[role].token});
  const backend=await enrolledBackend({root,home,identity,name:profile,minimumZats:standardMinimumZats,importAtPeers:true,client:peer('client'),cosigner:peer('cosigner'),lender:peer('lender')});
  // Without the explicit bounded-test flag, deposits wait for every readiness check.
  const rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL??'';
  const zecRocks=async(height:number)=>{const {stdout}=await promisify(execFile)(binary,['--block-hash',String(height)],{timeout:30_000});return String(JSON.parse(stdout).hash);};
  const intakeGate=acceptance?undefined:()=>assertIntakeOpen(root,liveReadinessDeps(rpc,zecRocks));
  const runner=await freshJourney(root,profile,true,backend,{myWallet:true,myLender:true,userRun:true,intakeGate,claim:claimOperations(peer('lender',defaultPorts.escrow),peer('cosigner',defaultPorts.escrow)),refund:claimOperations(peer('client',defaultPorts.escrow),peer('cosigner',defaultPorts.escrow),'testnet-escrow-paid')}),http=freshServer('http://127.0.0.1:3000',{...runner,health:backend.health});
  try{await listen(http.server,43120);console.log(`Loan ${loan} is ready. Open http://127.0.0.1:3000 and press Ctrl+C here to stop. Public deposits remain disabled.`);await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});}finally{await close(http.server);await http.drain();}
 }finally{identity.destroy();}
}
void main().catch(e=>{console.error(e instanceof Error&&e.message.length<200?e.message:'Loan runner stopped. Preserve all state and retry the same loan.');process.exitCode=1;});
