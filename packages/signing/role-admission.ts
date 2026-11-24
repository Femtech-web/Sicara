import {readFile,writeFile,open,mkdir,stat,access} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {observeRoleAnchor,VerificationUnavailable,type ChainTrust} from '../verification/chain-verification';
import {verifyAnchorEvidence,verifyLenderInput,awaitNoteCheck,heightBefore,AnchorConflict} from '../verification/anchor-evidence';
import {admitEscrowRole} from './escrow-admission';
import {createPublicClient,http,keccak256} from 'viem';
import {sepolia} from 'viem/chains';
import {CommonCeilingSettlementVerifier,type CommonSettlementBinding,commonSettlementAbi} from '../verification/lock-settlement';
type MarketPin=Pick<CommonSettlementBinding,'pool'|'loanId'|'borrower'|'runtimeCodeHash'|'repaymentCutoff'|'settlementCutoff'>;
export type RolePolicy={market?:MarketPin;scope:'locked-default'|'paid-shielded-return';job:string;binding?:CommonSettlementBinding;trust:ChainTrust;digest:string;anchor:string;expiry:number;anchorHeight:number;anchorHash:string;nullifier:string;custodyKey:string;secondOperator?:{evidenceHeight:number};allowBackup?:boolean;releaseCutoff?:number;utxo?:{address:string;txid:string;index:number;script:string;birthday:number}};
const committed=(path:string)=>access(path).then(()=>true,()=>false);
/** The client names the birthday and a late one would hide an earlier spend, so each signer
 * also starts from its own enrollment time. Block times are rough, hence the margin. */
export async function checkPeerNote(home:string,q:{binary:string;birthday:number;toHeight:number;toHash:string;nullifier:string},signal:AbortSignal,waitMs?:number){
 const enrolled=(await stat(join(home,'role.json'))).mtimeMs/1000,fromHeight=Math.max(1,Math.min(q.birthday,await heightBefore(enrolled,q.toHeight,signal)-40));
 await awaitNoteCheck({binary:q.binary,fromHeight,toHeight:q.toHeight,toHash:q.toHash,nullifier:q.nullifier},waitMs);
}
/** Each process checks its own pinned policy and chains before creating nonces. */
export async function admitRole(home:string,jobId:string,binary:string,rpc:string|undefined,partner:'cosigner'|'lender'='cosigner',checkOnly=false){
 const bytes=await readFile(join(home,'jobs',`${jobId}.json`));const job=JSON.parse(String(bytes));
 if(job.id!==jobId)throw new Error('Job mismatch');
 if(job.mode==='offline-fixture')return undefined;
 if(['testnet-escrow-paid','testnet-escrow-unpaid'].includes(job.mode))return admitEscrowRole(home,jobId,binary,rpc,partner);
 if(!['testnet-default','testnet-paid-return'].includes(job.mode))throw new Error('Live signing is not configured');
 const policy=JSON.parse(await readFile(join(home,'policies',`${jobId}.json`),'utf8')) as RolePolicy;
 const isDefault=job.mode==='testnet-default';
 if(!isDefault&&partner==='lender'&&policy.allowBackup!==true)throw new Error('Backup is not provisioned');
 if(!Number.isSafeInteger(policy.anchorHeight)||policy.anchorHeight<1||!/^[a-f0-9]{64}$/.test(policy.anchorHash)||policy.nullifier!==job.nullifier||policy.custodyKey!==job.custodyKey)throw new Error('Invalid pinned collateral binding');
 if(policy.scope!==(isDefault?'locked-default':'paid-shielded-return')||policy.job!==jobId||policy.digest!==job.digest||policy.anchor!==job.anchor||policy.expiry!==job.expiry)throw new Error('Pinned policy mismatch');
 // Every signer checks the second operator itself. Larger-collateral loans cannot opt out,
 // because the on-chain minimum below stops a job from understating its size.
 if((job.minimumZats!==undefined||policy.trust==='mined-anchor-second-operator')&&!policy.secondOperator)throw new Error('Second-operator evidence required');
 let settledHash:string|undefined,settledBlock:bigint|undefined;
 const pinPath=join(home,`market-${job.custodyKey}.json`);
 if(isDefault){
  const m=policy.market;if(!rpc||!m||!/^0x[a-fA-F0-9]{40}$/.test(m.pool)||!/^0x[a-fA-F0-9]{64}$/.test(m.loanId)||!/^0x[a-fA-F0-9]{40}$/.test(m.borrower))throw new Error('Missing pinned default market');
  const c=createPublicClient({chain:sepolia,transport:http(rpc,{timeout:15000,retryCount:0})});
  // A failed read, or a node that has not seen the contract yet, says nothing about the market.
  const seen=await Promise.all([c.getChainId(),c.getCode({address:m.pool}),c.readContract({address:m.pool,abi:commonSettlementAbi,functionName:'repaymentCutoff'}),c.readContract({address:m.pool,abi:commonSettlementAbi,functionName:'settlementCutoff'}),c.readContract({address:m.pool,abi:commonSettlementAbi,functionName:'minimumCollateralZats'})]).catch(()=>{throw new VerificationUnavailable();});
  const [chain,code,pay,settle,onChainMinimum]=seen;if(!code)throw new VerificationUnavailable();
  if(chain!==11155111)throw new Error('Wrong default market chain');
  if(keccak256(code)!==m.runtimeCodeHash)throw new Error('Default market code changed');
  if(pay!==BigInt(m.repaymentCutoff)||settle!==BigInt(m.settlementCutoff))throw new Error('Default market terms changed');
  // The chain, not the job, says how much collateral the default must pay.
  if(onChainMinimum!==BigInt(job.minimumZats??100_000))throw new Error('Default minimum differs from the market');
  if(!checkOnly)try{const f=await open(pinPath,'wx',0o600);try{await f.writeFile(JSON.stringify(m));await f.sync();}finally{await f.close();}}catch(e){
   if((e as NodeJS.ErrnoException).code!=='EEXIST'||await readFile(pinPath,'utf8')!==JSON.stringify(m)&&await committed(join(home,'loan-decisions',`${job.custodyKey}.default`)))throw e;
   // Until this signer freezes a default, a retired market can give way to a new one.
   await writeFile(pinPath,JSON.stringify(m),{mode:0o600});
  }
 }else{
  const pin=JSON.parse(await readFile(pinPath,'utf8')) as MarketPin;
  if(!policy.binding||Object.entries(pin).some(([k,v])=>policy.binding![k as keyof CommonSettlementBinding]!==v))throw new Error('Release market differs from frozen loan');
 }

 if(!isDefault){
  if(!rpc||!policy.binding||policy.binding.custodyKey!==`0x${job.custodyKey}`)throw new Error('Missing pinned settlement');
  const verified=await new CommonCeilingSettlementVerifier(rpc).verify(policy.binding);settledHash=verified.settlementBlockHash;settledBlock=verified.settlementBlock;
 }
 if(isDefault&&policy.utxo){const u=policy.utxo;if(!/^[a-f0-9]{64}$/.test(u.txid)||!Number.isSafeInteger(u.index)||u.index<0||u.index>0xffffffff)throw new Error('Invalid UTXO');const b=Buffer.alloc(36);Buffer.from(u.txid,'hex').reverse().copy(b);b.writeUInt32LE(u.index,32);if(createHash('sha256').update(b).digest('hex')!==job.frozen?.lender_outpoint)throw new Error('Wrong default UTXO');}
 if(isDefault&&(!policy.utxo||policy.releaseCutoff!==job.frozen?.release_cutoff))throw new Error('Default funding policy missing');
 const observation=await observeRoleAnchor(binary,{height:policy.anchorHeight,blockHash:policy.anchorHash,root:job.anchor,expiry:isDefault?policy.releaseCutoff!:job.expiry,...(isDefault?{utxo:policy.utxo}:{})},policy.trust);
 if(!isDefault){const c=createPublicClient({chain:sepolia,transport:http(rpc!,{timeout:15000,retryCount:0})});const [block,tip]=await Promise.all([c.getBlock({blockNumber:settledBlock!}),c.getBlockNumber()]);assertCanonicalSettlement(settledBlock!,settledHash!,block.hash,tip);}
 if(policy.secondOperator){
  const signal=AbortSignal.timeout(90_000);
  try{
   await verifyAnchorEvidence({binary,height:policy.anchorHeight,blockHash:policy.anchorHash,root:job.anchor,evidenceHeight:policy.secondOperator.evidenceHeight},signal);
   if(isDefault&&policy.utxo){await verifyLenderInput(policy.utxo,signal);
    // The peers lend against this note. The borrower already checked its own at the scan.
    const own=JSON.parse(await readFile(join(home,'role.json'),'utf8')) as {role?:string};
    if(own.role!=='client')await checkPeerNote(home,{binary,birthday:policy.utxo.birthday,toHeight:policy.anchorHeight,toHash:policy.anchorHash,nullifier:job.nullifier},signal);
   }
  }catch(e){if(e instanceof VerificationUnavailable||e instanceof AnchorConflict)throw e;throw new VerificationUnavailable();}
 }
 if(checkOnly)return undefined;
 const token=randomBytes(16).toString('hex');await mkdir(join(home,'admissions'),{recursive:true,mode:0o700});
 const file=await open(join(home,'admissions',`${token}.json`),'wx',0o600);
 try{await file.writeFile(JSON.stringify({scope:isDefault?'local-role-default':'local-role-paid-return',partner,job:jobId,digest:job.digest,jobHash:createHash('sha256').update(bytes).digest('hex'),verifiedAt:Date.now(),tipHeight:observation.tipHeight,chainTrust:policy.trust,independentSources:observation.independentSources,independentOperators:false}));await file.sync();}finally{await file.close();}
 const parent=await open(join(home,'admissions'),'r');try{await parent.sync();}finally{await parent.close();}return token;
}

/** The already verified zero-debt state is immutable in the pinned bytecode.
 * After the Zcash read, recheck its canonical block and confirmation depth. */
export function assertCanonicalSettlement(height:bigint,expectedHash:string,actualHash:string|null,tip:bigint){
 if(actualHash!==expectedHash||tip<height+11n)throw new Error('Settlement changed or lost confirmation depth');
}
