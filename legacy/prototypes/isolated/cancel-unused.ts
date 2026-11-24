/** Isolated closed-market cancellation. Never accepts a local 'unregistered' flag. */
import {spawn} from 'node:child_process';
import {readFile,open} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {join,resolve} from 'node:path';
import {createPublicClient,http,keccak256,parseAbi,zeroAddress,zeroHash,type Hex,type Transport} from 'viem';
import {sepolia} from 'viem/chains';
import {commonSettlementAbi} from '../../../packages/verification/lock-settlement';
const root=resolve(import.meta.dirname,'../../..');
const hash=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
export const cancellationAbi=[...commonSettlementAbi,...parseAbi(['function owner() view returns(address)','function token() view returns(address)','function offerForLoan(bytes32) view returns(bytes32)','function positionState(bytes32) view returns(address,bytes32,bytes32,bytes32)'])];
export async function verifyUnusedMarket(rpc:string,market:Record<string,unknown>,run:Record<string,unknown>,key:string,transport?:Transport){
 if(market.session!==run.session||market.scenario!=='default'||run.scenario!=='default'||market.pool!==run.pool||market.runtimeCodeHash!==run.runtimeCodeHash||market.token!==run.token||market.attestor!==run.borrower||run.custodyKey!==`0x${key}`||market.chainId!==11155111||market.publicDepositsEnabled!==false||run.registered===true||run.borrowVerified===true||run.eligibility!==undefined)throw new Error('Cancellation identity mismatch');
 for(const v of [market.pool,market.token,market.attestor])if(typeof v!=='string'||!/^0x[0-9a-fA-F]{40}$/.test(v)||v===zeroAddress)throw new Error('Invalid market identity');
 for(const v of [market.runtimeCodeHash,run.loanId,run.offerId,`0x${key}`])if(typeof v!=='string'||!/^0x[0-9a-fA-F]{64}$/.test(v)||v===zeroHash)throw new Error('Invalid cancellation binding');
 const c=createPublicClient({chain:sepolia,transport:transport??http(rpc,{timeout:15_000,retryCount:0})});
 if(await c.getChainId()!==11155111)throw new Error('Wrong cancellation chain');
 const tip=await c.getBlockNumber();if(tip<12n)throw new Error('No confirmed cancellation state');
 const block=await c.getBlock({blockNumber:tip-11n});
 const address=market.pool as Hex,read={address,abi:cancellationAbi,blockNumber:block.number} as const;
 const [code,owner,token,cutoff,settlement,keyUsed,loan,offer,position]=await Promise.all([
  c.getCode({address,blockNumber:block.number}),c.readContract({...read,functionName:'owner'}),c.readContract({...read,functionName:'token'}),
  c.readContract({...read,functionName:'repaymentCutoff'}),c.readContract({...read,functionName:'settlementCutoff'}),
  c.readContract({...read,functionName:'consumedCustodyKey',args:[`0x${key}`]}),c.readContract({...read,functionName:'loanState',args:[run.loanId as Hex]}),
  c.readContract({...read,functionName:'offerForLoan',args:[run.loanId as Hex]}),c.readContract({...read,functionName:'positionState',args:[run.offerId as Hex]}),
 ]);
 if(!code||keccak256(code)!==market.runtimeCodeHash||owner.toLowerCase()!==String(market.attestor).toLowerCase()||token.toLowerCase()!==String(market.token).toLowerCase()||cutoff!==BigInt(Number(market.repaymentCutoff))||settlement!==BigInt(Number(market.settlementCutoff))||block.timestamp<cutoff||keyUsed||loan[0]!==zeroAddress||offer!==zeroHash||position[1]!==zeroHash)throw new Error('Market not closed and unused');
 if((await c.getBlock({blockNumber:block.number})).hash!==block.hash)throw new Error('Cancellation observation reorganized');
 return {block:block.number.toString(),blockHash:block.hash};
}
async function native(action:string,session:string,admission?:string){
 return new Promise<Record<string,unknown>>((accept,reject)=>{
  const sending=action==='cancel-send';
  const child=spawn(join(root,'.local/native-target/release/sicara-native'),['--live-session','--trusted-test-source',...(sending?['--send-isolated-test']:[])],{cwd:root,env:{PATH:process.env.PATH,RAYON_NUM_THREADS:'2',NODE_ENV:'development'},stdio:['pipe','pipe','pipe']});
  let stdout='',failed=false;const stop=()=>{failed=true;child.kill('SIGTERM');};const timer=setTimeout(stop,130_000);
  process.once('SIGINT',stop);process.once('SIGTERM',stop);child.stderr.resume();child.on('error',stop);child.stdin.on('error',stop);
  child.stdout.on('data',b=>{stdout+=String(b);if(stdout.length>20_000)stop();});
  child.on('close',code=>{clearTimeout(timer);process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);try{
   if(failed||code!==0||/fvk|spendingKey|keyPackage|rawTransaction|redactedPczt/i.test(stdout))throw new Error('Cancellation native stage stopped');
   const report=JSON.parse(stdout);if(report.broadcastEnabled!==sending||report.publicDepositsEnabled!==false||report.session!==session)throw new Error('Invalid cancellation report');accept(report);
  }catch(error){reject(error);}});
  child.stdin.end(JSON.stringify({action,session,scenario:'default',...(admission?{admission}:{})}));
 });
}
async function main(){
 const [action,session,...flags]=process.argv.slice(2);
 if(!['cancel-prepare','cancel-sign','cancel-send','cancel-confirm'].includes(action)||!/^[a-f0-9]{32}$/.test(session??'')||!flags.includes('--trusted-test-source')||flags.some(v=>!['--trusted-test-source','--send-isolated-test'].includes(v))||flags.includes('--send-isolated-test')!==(action==='cancel-send'))throw new Error('Explicit isolated cancellation flags required');
 const base=join(root,'.local/isolated-live',session);let admission:string|undefined;
 if(action==='cancel-sign'||action==='cancel-send'){
  const rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;if(!rpc)throw new Error('Sepolia RPC required');
  const marketBytes=await readFile(join(base,'public/default-market.json')),runBytes=await readFile(join(base,'public/default-sepolia.json'));
  const market=JSON.parse(String(marketBytes)),run=JSON.parse(String(runBytes));
  const f=JSON.parse(await readFile(join(base,'public/default-frozen-default.json'),'utf8'));
  const p=JSON.parse(await readFile(join(base,'public/default-cancel-proposal.json'),'utf8'));
  if(f.session!==session||f.scenario!=='default'||f.commonMinimumVerified!==true||p.session!==session||p.scenario!=='default'||p.custodyKey!==f.custodyKey||p.nullifier!==f.nullifier)throw new Error('Cancellation proposal mismatch');
  const first=await verifyUnusedMarket(rpc,market,run,f.custodyKey),second=await verifyUnusedMarket(rpc,market,run,f.custodyKey);
  if(first.block!==second.block||first.blockHash!==second.blockHash)throw new Error('Cancellation observations changed');
  admission=randomBytes(16).toString('hex');
  const receipt={version:1,scope:'closed-market-unused-key',session,scenario:'default',custodyKey:f.custodyKey,nullifier:f.nullifier,digest:p.digest,proposalHash:p.proposalHash,marketHash:hash(marketBytes),runHash:hash(runBytes),...first,verifiedAt:Date.now(),independentOperators:false};
  for(const role of ['client','lender']){const file=await open(join(base,role,`default-cancel-admission-${admission}.json`),'wx',0o600);try{await file.writeFile(JSON.stringify(receipt));await file.sync();}finally{await file.close();}const dir=await open(join(base,role),'r');try{await dir.sync();}finally{await dir.close();}}
 }
 console.log(JSON.stringify(await native(action,session,admission),null,2));
}
if(process.argv[1]===import.meta.filename)void main().catch(()=>{console.error('Cancellation stopped. Preserve shares, exact packets and records; no automatic replacement.');process.exitCode=1;});
