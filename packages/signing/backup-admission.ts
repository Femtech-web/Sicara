/** Fresh canonical repayment admission for the one-host backup harness only.
 * Actual client FROST participation authorizes its receiver; these files are
 * not a substitute for the original client share or independent signers.
 */
import {createHash,randomBytes} from 'node:crypto';
import {open,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {CommonCeilingSettlementVerifier,CommonSettlementBinding} from '../verification/lock-settlement';
import type {LockEffects} from '../verification/lock-effects';

export type BackupAction='backup-transition'|'backup-sign'|'backup-broadcast';
export type BackupProposal={version:1;session:string;scenario:string;stage:'transition'|'refund';digest:string;proposalHash:string;escrowKey:string;nullifier:string;privateOutputPolicyVerified:true;broadcastEnabled:false;independentOperators:false;custodyKey?:string;txid?:string;maturityHeight?:number;redactedPczt?:string};
const hex=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const hash=(v:Uint8Array)=>createHash('sha256').update(v).digest('hex');
export function checkBackupProposal(p:BackupProposal,session:string,scenario:string,stage:'transition'|'refund',escrowKey:string,frozen:{custodyKey:string;defaultDigest:string;defaultTxid:string;nullifier:string;maturityHeight:number}){
 if(p.version!==1||p.session!==session||p.scenario!==scenario||p.stage!==stage||p.escrowKey!==escrowKey||
  ![p.digest,p.proposalHash,p.escrowKey,p.nullifier].every(hex)||p.privateOutputPolicyVerified!==true||p.broadcastEnabled!==false||p.independentOperators!==false)throw new Error('Invalid backup proposal');
 const allowed=stage==='transition'?['version','session','scenario','stage','digest','proposalHash','txid','custodyKey','escrowKey','nullifier','privateOutputPolicyVerified','maturityHeight','broadcastEnabled','independentOperators']:['version','session','scenario','stage','digest','proposalHash','escrowKey','nullifier','redactedPczt','privateOutputPolicyVerified','broadcastEnabled','independentOperators'];
 if(Object.keys(p).sort().join(',')!==allowed.sort().join(','))throw new Error('Unexpected backup proposal fields');
 if(stage==='transition'&&(p.custodyKey!==frozen.custodyKey||p.digest!==frozen.defaultDigest||p.txid!==frozen.defaultTxid||p.nullifier!==frozen.nullifier||p.maturityHeight!==frozen.maturityHeight))throw new Error('Frozen backup transition changed');
 if(stage==='refund'&&(!p.redactedPczt||!/^(?:[a-f0-9]{2})+$/.test(p.redactedPczt)||p.redactedPczt.length>3_800_000||hash(Buffer.from(p.redactedPczt,'hex'))!==p.proposalHash))throw new Error('Escrow refund proposal changed');
}
async function save(path:string,value:unknown){const f=await open(path,'wx',0o600);try{await f.writeFile(JSON.stringify(value));await f.sync();}finally{await f.close();}}
export async function admitBackup(
 directory:string,session:string,scenario:string,action:BackupAction,
 verifier:Pick<CommonCeilingSettlementVerifier,'verify'>,
 effects:(transaction:Uint8Array,key:string,nullifier:string)=>Promise<LockEffects>,
){
 const read=async(name:string)=>JSON.parse(await readFile(join(directory,'public',name),'utf8'));
 const bytes=await readFile(join(directory,'public',`${scenario}-loan-binding.json`));
 const binding=JSON.parse(bytes.toString('utf8')) as CommonSettlementBinding;
 const frozen=await read(`${scenario}-frozen-default.json`);
 const group=await read(`${scenario}.json`);
 const stage=action==='backup-transition'?'transition':'refund';
 const proposal=await read(`${scenario}-backup-${stage}-proposal.json`) as BackupProposal;
 if(frozen.session!==session||frozen.scenario!==scenario||frozen.commonMinimumVerified!==true||
  binding.custodyKey!==`0x${frozen.custodyKey}`||group.custodyKey!==frozen.custodyKey)throw new Error('Backup loan group changed');
 checkBackupProposal(proposal,session,scenario,stage,group.escrowKey,frozen);
 // Separate checks for each local role. Same host/RPC is NOT independence.
 const first=await verifier.verify(binding);
 if(stage==='refund'){
  for(const role of ['cosigner','lender']){
   void role;
   const e=await effects(Buffer.from(proposal.redactedPczt!,'hex'),proposal.escrowKey,proposal.nullifier);
   if(e.digest!==proposal.digest||e.nullifier!==proposal.nullifier||e.plaintextPresent||!e.privateReturnPolicyVerified||!e.shieldedOnly||e.lockTime!==0||e.expiryHeight!==0)throw new Error('Backup escrow effects rejected');
  }
 }
 const second=await verifier.verify(binding);
 if(first.kind!=='verified-common-ceiling-settlement'||second.kind!==first.kind||first.settlementBlock!==second.settlementBlock||first.settlementBlockHash!==second.settlementBlockHash)throw new Error('Backup settlement changed');
 const token=randomBytes(16).toString('hex');
 const receipt={version:1,scope:'canonical-repaid-backup-admission',session,scenario,action,stage,
  bindingFileHash:hash(bytes),digest:proposal.digest,proposalHash:proposal.proposalHash,escrowKey:proposal.escrowKey,
  pool:binding.pool,loanId:binding.loanId,settlementTx:binding.settlementTx,partner:'client',
  settlementBlock:first.settlementBlock.toString(),settlementBlockHash:first.settlementBlockHash,verifiedAt:Date.now(),independentOperators:false};
 for(const role of ['cosigner','lender']){
  await save(join(directory,role,`${scenario}-backup-${stage}-admission-${token}.json`),receipt);
  const parent=await open(join(directory,role),'r');try{await parent.sync();}finally{await parent.close();}
 }
 return token;
}
