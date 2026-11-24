/** Existing-session reconciliation only: no wallet/key reads, signing or sends. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {open,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {CommonCeilingSettlementVerifier,type CommonSettlementBinding} from '../../../packages/verification/lock-settlement';
import type {ChainObservation,IsolatedLock} from '../../../packages/verification/isolated-release';
import {reconcileRepaidLoan} from './reconcile-loan';

let phase='arguments-and-pinned-records';
async function main(){
 const [session,scenario,flag,...extra]=process.argv.slice(2);
 if(!/^[a-f0-9]{32}$/.test(session??'')||!['release','default','recovery'].includes(scenario??'')||flag!=='--trusted-test-source'||extra.length)throw new Error('Use SESSION SCENARIO --trusted-test-source');
 const rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;
 if(!rpc)throw new Error('Server-side Sepolia RPC required');
 const root=resolve(import.meta.dirname,'../../..');
 const directory=join(root,'.local/isolated-live',session,'public');
 const read=async(name:string)=>JSON.parse(await readFile(join(directory,name),'utf8'));
 const frozen=await read(`${scenario}-frozen-default.json`);
 const binding=await read(`${scenario}-loan-binding.json`) as CommonSettlementBinding;
 if(frozen.session!==session||frozen.scenario!==scenario||frozen.state!=='live-default-frozen-not-borrowed'||frozen.commonMinimumVerified!==true||frozen.independentOperators!==false||frozen.broadcastEnabled!==false)throw new Error('Missing isolated frozen-default evidence');
 const {settlementTx,...settlement}=binding;
 const lock:IsolatedLock={version:1,custodyKey:frozen.custodyKey,nullifier:frozen.nullifier,defaultDigest:frozen.defaultDigest,lenderOutpointHash:frozen.lenderOutpointHash,
  schedule:{maturityHeight:frozen.maturityHeight,releaseExpiryHeight:frozen.releaseExpiryHeight,releaseConfirmations:10,releaseAdmissionBuffer:20,repaymentCutoff:binding.repaymentCutoff,settlementCutoff:binding.settlementCutoff},settlement};
 const binary=join(root,'.local/native-target/release/sicara-native');
 const observe=async():Promise<ChainObservation>=>{
  phase='zcash-observation';
  const {stdout}=await promisify(execFile)(binary,['--chain-snapshot','--trusted-test-source'],{cwd:root,env:{RAYON_NUM_THREADS:'2'},timeout:60_000,maxBuffer:100_000});
  const report=JSON.parse(stdout);
  if(report.canonicalConsensusProven!==false||report.readyForFundedTest!==false)throw new Error('Unexpected observer scope');
  return report;
 };
 const verifier=new CommonCeilingSettlementVerifier(rpc);
 const result=await reconcileRepaidLoan(lock,{...settlement,settlementTx},async b=>{phase='sepolia-settlement-verification';return verifier.verify(b);},observe,'trusted-single-server-test-only');
 phase='save-reconciliation-report';
 const report={version:1,session,scenario,observedAt:Date.now(),...result};
 const file=await open(join(directory,`${scenario}-reconciliation-${report.observedAt}.json`),'wx',0o600);
 try{await file.writeFile(JSON.stringify(report,null,2));await file.sync();}finally{await file.close();}
 const parent=await open(directory,'r');try{await parent.sync();}finally{await parent.close();}
 console.log(JSON.stringify(report,null,2));
}
void main().catch((error:unknown)=>{
 console.error(`Loan reconciliation stopped during ${phase}. Preserve the session; no signing or send occurred.`);
 if(error instanceof Error&&/^[A-Za-z]{1,60}$/.test(error.name))console.error(`Failure type: ${error.name}`);
 // Do not forward native diagnostics, RPC bodies, URLs or environment values.
 if(error instanceof Error&&/^(Reconciliation binding changed|Verified repayment binding changed|Invalid pinned settlement binding|Wrong settlement network|Receipt failed, wrong pool or insufficient confirmations|Registration binding changed|Registered claim\/key mismatch|Settlement event missing|Reorganized settlement|Unapproved runtime code|Unsettled or mismatched common policy|Late settlement lacks verified zero-debt recovery|Settlement changed during verification|Missing fresh cross-checked chain observation|Unexpected observer scope|Missing isolated frozen-default evidence|Server-side Sepolia RPC required)$/.test(error.message))console.error(error.message);
 process.exitCode=1;
});
