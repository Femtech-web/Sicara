/** Isolated local escrow policy. Missing debt proof means wait, never default. */
import {readFile,mkdir,open} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {createPublicClient,http} from 'viem';
import {sepolia} from 'viem/chains';
import {CommonCeilingSettlementVerifier,commonSettlementAbi,type CommonSettlementBinding} from '../verification/lock-settlement';
import {observeRoleAnchor,chainTrust,VerificationUnavailable,type ChainTrust} from '../verification/chain-verification';
import {verifyAnchorEvidence,awaitNoteCheck,AnchorConflict} from '../verification/anchor-evidence';
export type EscrowPolicy={version:1;job:string;mode:'testnet-escrow-paid'|'testnet-escrow-unpaid';trust:ChainTrust;digest:string;nullifier:string;escrowKey:string;anchor:string;anchorHeight:number;anchorHash:string;transitionTxid:string;maturity:number;escrowFvk:string;binding:CommonSettlementBinding;secondOperator?:{evidenceHeight:number}};
type Job={id:string;mode:string;digest:string;nullifier:string;custodyKey:string;anchor:string;expiry:number;minimumZats?:number};
export function checkEscrowPolicy(p:EscrowPolicy,j:Job,role:string,partner:string){
 chainTrust(p.trust);
 const primary=p.mode==='testnet-escrow-unpaid'?'lender':'client';
 if(p.version!==1||!['testnet-escrow-paid','testnet-escrow-unpaid'].includes(p.mode)||!['cosigner',primary].includes(role)||partner!=='cosigner'||p.job!==j.id||p.mode!==j.mode||p.digest!==j.digest||p.nullifier!==j.nullifier||p.escrowKey!==j.custodyKey||p.anchor!==j.anchor||j.expiry!==0)throw new Error('Escrow role/outcome binding mismatch');
 if(![p.job].every(x=>/^[a-f0-9]{32}$/.test(x))||![p.digest,p.nullifier,p.escrowKey,p.anchor,p.anchorHash,p.transitionTxid].every(x=>/^[a-f0-9]{64}$/.test(x))||!/^[a-f0-9]{192}$/.test(p.escrowFvk)||p.escrowFvk.slice(0,64)!==p.escrowKey||!Number.isSafeInteger(p.anchorHeight)||!Number.isSafeInteger(p.maturity)||p.maturity<1||p.anchorHeight<p.maturity)throw new Error('Invalid escrow chain policy');
}
export async function admitEscrowRole(home:string,jobId:string,binary:string,rpc:string|undefined,partner:string){
 if(!rpc)throw new Error('Escrow requires a settlement RPC');
 const bytes=await readFile(join(home,'jobs',`${jobId}.json`)),job=JSON.parse(String(bytes));
 const policy=JSON.parse(await readFile(join(home,'policies',`${jobId}.json`),'utf8')) as EscrowPolicy;
 const role=JSON.parse(await readFile(join(home,'role.json'),'utf8'));
 checkEscrowPolicy(policy,job,role.role,partner);
 if(policy.trust==='mined-anchor-second-operator'&&!policy.secondOperator)throw new Error('Second-operator evidence required');
 // Enrollment copies each role's own frozen original-loan record and market.
 const origin=JSON.parse(await readFile(join(home,'origin.json'),'utf8'));
 if(origin.custodyKey!==policy.binding.custodyKey||origin.escrowKey!==policy.escrowKey||origin.transitionTxid!==policy.transitionTxid||origin.maturity!==policy.maturity||Object.entries(origin.market).some(([k,v])=>policy.binding[k as keyof CommonSettlementBinding]!==v))throw new Error('Escrow differs from frozen original loan');
 const c=createPublicClient({chain:sepolia,transport:http(rpc,{timeout:15000,retryCount:0})});
 // The chain, not the job, says how much the escrow must hold.
 const minimum=await c.readContract({address:policy.binding.pool,abi:commonSettlementAbi,functionName:'minimumCollateralZats'});
 if(minimum!==BigInt(job.minimumZats??100_000))throw new Error('Escrow minimum differs from the market');
 const verifier=new CommonCeilingSettlementVerifier(rpc),paid=policy.mode==='testnet-escrow-paid';
 const decision=paid?await verifier.verify(policy.binding):await verifier.verifyUnsettledAfterCutoff(policy.binding);
 const block=decision.kind==='verified-common-ceiling-settlement'?decision.settlementBlock:decision.observedBlock;
 const hash=decision.kind==='verified-common-ceiling-settlement'?decision.settlementBlockHash:decision.observedBlockHash;
 const observation=await observeRoleAnchor(binary,{height:policy.anchorHeight,blockHash:policy.anchorHash,root:policy.anchor,expiry:0,escrow:{txid:policy.transitionTxid,fvk:policy.escrowFvk,nullifier:policy.nullifier,maturity:policy.maturity,minimum:Number(minimum)}},policy.trust);
 const [canonical,tip]=await Promise.all([c.getBlock({blockNumber:block}),c.getBlockNumber()]);if(canonical.hash!==hash||tip<block+11n)throw new Error('Escrow debt decision reorganized');
 if(policy.secondOperator){
  try{const signal=AbortSignal.timeout(90_000);await verifyAnchorEvidence({binary,height:policy.anchorHeight,blockHash:policy.anchorHash,root:policy.anchor,evidenceHeight:policy.secondOperator.evidenceHeight},signal);await awaitNoteCheck({binary,fromHeight:policy.maturity,toHeight:policy.anchorHeight,toHash:policy.anchorHash,nullifier:policy.nullifier});}
  catch(e){if(e instanceof VerificationUnavailable||e instanceof AnchorConflict)throw e;throw new VerificationUnavailable();}
 }
 const token=randomBytes(16).toString('hex');await mkdir(join(home,'admissions'),{recursive:true,mode:0o700});const f=await open(join(home,'admissions',`${token}.json`),'wx',0o600);try{await f.writeFile(JSON.stringify({scope:paid?'local-role-escrow-paid':'local-role-escrow-unpaid',partner,job:jobId,digest:job.digest,jobHash:createHash('sha256').update(bytes).digest('hex'),verifiedAt:Date.now(),tipHeight:observation.tipHeight,chainTrust:policy.trust,independentSources:observation.independentSources,independentOperators:false}));await f.sync();}finally{await f.close();}
 const dir=await open(join(home,'admissions'),'r');try{await dir.sync();}finally{await dir.close();}return token;
}
