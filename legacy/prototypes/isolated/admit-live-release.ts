/** Private local role-service runner. Reads amount-free proposals only. No signing or broadcasting. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {open,readFile,rename} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {CommonCeilingSettlementVerifier,type CommonSettlementBinding} from '../../../packages/verification/lock-settlement';
import {IsolatedReleaseCoordinator,type ChainObservation,type IsolatedLock} from '../../../packages/verification/isolated-release';
import {releaseEffects} from '../../../packages/verification/lock-effects';

const root=resolve(import.meta.dirname,'../../..');
const binary=join(root,'.local/native-target/release/sicara-native');
async function read(path:string){return JSON.parse(await readFile(path,'utf8'));}
async function save(path:string,value:Record<string,unknown>){
 // Refresh only the verification time for the same immutable release decision.
 try{const {verifiedAt:oldTime,...old}=JSON.parse(await readFile(path,'utf8'));void oldTime;
  const {verifiedAt:newTime,...next}=value;void newTime;
  if(JSON.stringify(old)!==JSON.stringify(next))throw new Error('Release admission changed');
 }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 const temp=`${path}.${randomUUID()}.tmp`;const f=await open(temp,'wx',0o600);
 try{await f.writeFile(JSON.stringify(value));await f.sync();}finally{await f.close();}
 await rename(temp,path);const p=await open(resolve(path,'..'),'r');try{await p.sync();}finally{await p.close();}
}
async function observe():Promise<ChainObservation>{
 const {stdout}=await promisify(execFile)(binary,['--chain-snapshot','--trusted-test-source'],{cwd:root,env:{RAYON_NUM_THREADS:'2'},timeout:60_000,maxBuffer:100_000});
 const r=JSON.parse(stdout);if(r.canonicalConsensusProven!==false||r.readyForFundedTest!==false)throw new Error('Unexpected chain observer');
 return {kind:r.kind,network:r.network,pool:r.pool,height:r.height,tipHeight:r.tipHeight,blockHash:r.blockHash,root:r.root,observedAt:r.observedAt,sources:r.sources,quorum:r.quorum};
}
async function main(){
 const [session,scenario,flag,roleOption,...extra]=process.argv.slice(2);
 const role=roleOption?.replace('--role=','');
 const roles=role?[role]:['cosigner','lender'];
 if(!/^[a-f0-9]{32}$/.test(session??'')||!['release','default','recovery'].includes(scenario??'')||flag!=='--trusted-test-source'||extra.length||(roleOption!==undefined&&(!roleOption.startsWith('--role=')||!['cosigner','lender'].includes(role??''))))throw new Error('Use SESSION SCENARIO --trusted-test-source [--role=cosigner|lender]');
 const rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;if(!rpc)throw new Error('Server-side Sepolia RPC required');
 const base=join(root,'.local/isolated-live',session);
 const f=await read(join(base,'public',`${scenario}-frozen-default.json`));
 const b=await read(join(base,'public',`${scenario}-loan-binding.json`)) as CommonSettlementBinding;
 if(f.session!==session||f.scenario!==scenario||f.state!=='live-default-frozen-not-borrowed'||!f.commonMinimumVerified||f.independentOperators!==false||b.custodyKey!==`0x${f.custodyKey}`)throw new Error('Missing native frozen-default evidence');
 const {settlementTx,...settlement}=b;
 const lock:IsolatedLock={version:1,custodyKey:f.custodyKey,nullifier:f.nullifier,defaultDigest:f.defaultDigest,lenderOutpointHash:f.lenderOutpointHash,
  schedule:{maturityHeight:f.maturityHeight,releaseExpiryHeight:f.releaseExpiryHeight,releaseConfirmations:10,releaseAdmissionBuffer:20,repaymentCutoff:b.repaymentCutoff,settlementCutoff:b.settlementCutoff},settlement};
 const verifier=new CommonCeilingSettlementVerifier(rpc);
 const admissions:Array<{path:string;receipt:Record<string,unknown>}>=[];
 for(const role of roles){
  const proposal=await read(join(base,role,`${scenario}-release-proposal.json`));
  if(proposal.session!==session||proposal.scenario!==scenario||proposal.custodyKey!==lock.custodyKey||proposal.nullifier!==lock.nullifier||!/^[a-f0-9]+$/.test(proposal.redactedPczt))throw new Error('Role proposal mismatch');
  const directory=join(base,role,`${scenario}-admission`);
  const coordinator=new IsolatedReleaseCoordinator(directory,verifier,observe,releaseEffects(binary),'trusted-single-server-test-only');
  try{await readFile(join(directory,`${lock.custodyKey}.lock`));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;await coordinator.freeze(lock);}
  const result=await coordinator.prepareRelease(lock,settlementTx,Buffer.from(proposal.redactedPczt,'hex'));
  const receipt=await read(join(directory,`${lock.custodyKey}.release`));
  if(result.transactionDigest!==proposal.digest||receipt.transactionDigest!==proposal.digest||receipt.settlementTx!==settlementTx)throw new Error('Durable role admission mismatch');
  admissions.push({path:join(base,role,`${scenario}-release-admission.json`),receipt:{version:1,session,scenario,scope:'canonical-settlement-release-admission',transactionDigest:proposal.digest,custodyKey:lock.custodyKey,loanId:b.loanId,pool:b.pool,settlementTx,settlementBlock:receipt.settlementBlock,settlementBlockHash:receipt.settlementBlockHash}});
 }
 const verifiedAt=Date.now();
 for(const entry of admissions)await save(entry.path,{...entry.receipt,verifiedAt});
 console.log(JSON.stringify({session,scenario,state:role?'local-role-admitted-canonical-settlement':'both-local-role-services-admitted-canonical-settlement',role:role??'both-local-roles',signingEnabled:false,broadcastEnabled:false,independentOperators:false}));
}
void main().catch((error:unknown)=>{console.error('Release admission stopped. Preserve role records; no automatic signature or send.');if(error instanceof Error){const line=error.message.split('\n')[0];if(line.length<180&&!/https?:|password|private.?key|rpc_url/i.test(line))console.error(line);}process.exitCode=1;});
