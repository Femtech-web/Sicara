/** Isolated unpaid-loan recovery only. A deadline or missing proof never grants
 * lender entitlement: the pinned contract must finalize a nonzero-debt proof. */
import {createHash,randomBytes} from 'node:crypto';
import {open,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {checkBackupProposal,type BackupProposal} from './backup-admission';
import type {CommonCeilingSettlementVerifier,CommonSettlementBinding} from '../verification/lock-settlement';
import type {LockEffects} from '../verification/lock-effects';
export type UnpaidAction='unpaid-transition'|'unpaid-sign'|'unpaid-broadcast';
const hash=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
async function save(path:string,value:unknown){const file=await open(path,'wx',0o600);try{await file.writeFile(JSON.stringify(value));await file.sync();}finally{await file.close();}}
export async function admitUnpaid(directory:string,session:string,scenario:string,action:UnpaidAction,
 verifier:Pick<CommonCeilingSettlementVerifier,'verifyUnsettledAfterCutoff'>,
 effects:(transaction:Uint8Array,key:string,nullifier:string)=>Promise<LockEffects>){
 if(!['unpaid-transition','unpaid-sign','unpaid-broadcast'].includes(action)||!/^[a-f0-9]{32}$/.test(session)||!['release','default','recovery'].includes(scenario))throw new Error('Invalid unpaid action');
 const read=async(name:string)=>JSON.parse(await readFile(join(directory,'public',name),'utf8'));
 const bytes=await readFile(join(directory,'public',`${scenario}-loan-binding.json`));
 const binding=JSON.parse(bytes.toString()) as Omit<CommonSettlementBinding,'settlementTx'>;
 if('settlementTx' in binding)throw new Error('Repaid binding cannot authorize lender recovery');
 const frozen=await read(`${scenario}-frozen-default.json`),group=await read(`${scenario}.json`);
 if(frozen.session!==session||frozen.scenario!==scenario||frozen.commonMinimumVerified!==true||binding.custodyKey!==`0x${frozen.custodyKey}`||group.custodyKey!==frozen.custodyKey)throw new Error('Unpaid loan group changed');
 const stage=action==='unpaid-transition'?'transition':'claim';
 const proposal=await read(`${scenario}-unpaid-${stage}-proposal.json`) as BackupProposal;
 // The claim uses the same shielded-only, fixed-fee effects policy as a refund,
 // with a distinct lender entitlement, signing outcome and artifact namespace.
 checkBackupProposal(proposal,session,scenario,stage==='claim'?'refund':'transition',group.escrowKey,frozen);
 const first=await verifier.verifyUnsettledAfterCutoff(binding);
 if(stage==='claim')for(const role of ['cosigner','lender']){
  void role;
  const e=await effects(Buffer.from(proposal.redactedPczt!,'hex'),proposal.escrowKey,proposal.nullifier);
  if(e.digest!==proposal.digest||e.nullifier!==proposal.nullifier||e.plaintextPresent||!e.privateReturnPolicyVerified||!e.shieldedOnly||e.lockTime!==0||e.expiryHeight!==0||e.fee!==10000||e.actions!==2)throw new Error('Unpaid escrow effects rejected');
 }
 // Pin the first confirmed height: a newly mined block is not a reorg.
 // The verifier still rechecks canonical hashes and the immutable debt outcome.
 const second=await verifier.verifyUnsettledAfterCutoff(binding,first.observedBlock);
 if(first.kind!=='verified-unsettled-after-cutoff'||second.kind!==first.kind||first.observedBlock!==second.observedBlock||first.observedBlockHash!==second.observedBlockHash)throw new Error('Unpaid chain observation changed');
 const token=randomBytes(16).toString('hex');
 const receipt={version:1,scope:'canonical-unpaid-escrow-admission',session,scenario,action,stage,bindingFileHash:hash(bytes),digest:proposal.digest,proposalHash:proposal.proposalHash,escrowKey:proposal.escrowKey,pool:binding.pool,loanId:binding.loanId,partner:'lender',observedBlock:first.observedBlock.toString(),observedBlockHash:first.observedBlockHash,verifiedAt:Date.now(),independentOperators:false};
 for(const role of ['cosigner','lender']){await save(join(directory,role,`${scenario}-unpaid-${stage}-admission-${token}.json`),receipt);const parent=await open(join(directory,role),'r');try{await parent.sync();}finally{await parent.close();}}
 return token;
}
