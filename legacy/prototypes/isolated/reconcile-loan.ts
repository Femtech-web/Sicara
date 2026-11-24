/** Read-only route selection. This never admits, signs, rebuilds or sends a spend. */
import {checkChainObservation,checkSchedule,type ChainObservation,type ChainTrust,type IsolatedLock} from '../../../packages/verification/isolated-release';
import type {CommonSettlementBinding,ConfirmedSettlement} from '../../../packages/verification/lock-settlement';

export async function reconcileRepaidLoan(
 lock:IsolatedLock,
 binding:CommonSettlementBinding,
 verify:(binding:CommonSettlementBinding)=>Promise<ConfirmedSettlement>,
 observe:()=>Promise<ChainObservation>,
 trust:ChainTrust='independent-quorum',
 clock:()=>number=Date.now,
){
 checkSchedule(lock.schedule);
 const {settlementTx,...settlement}=binding;
 if(lock.version!==1||lock.custodyKey!==binding.custodyKey.slice(2)||
  lock.schedule.repaymentCutoff!==binding.repaymentCutoff||lock.schedule.settlementCutoff!==binding.settlementCutoff||
  Object.keys(settlement).length!==Object.keys(lock.settlement).length||
  Object.entries(settlement).some(([key,value])=>lock.settlement[key as keyof typeof lock.settlement]!==value))throw new Error('Reconciliation binding changed');
 const first=await observe();
 checkChainObservation(first,clock(),trust);
 // An expired clock, paid UI flag or absent outcome never establishes default.
 const verified=await verify({...settlement,settlementTx});
 if(verified.kind!=='verified-common-ceiling-settlement'||Object.entries(binding).some(([key,value])=>verified.binding[key as keyof CommonSettlementBinding]!==value))throw new Error('Verified repayment binding changed');
 const latest=await observe();
 checkChainObservation(latest,clock(),trust);
 const direct=latest.tipHeight+lock.schedule.releaseAdmissionBuffer<lock.schedule.releaseExpiryHeight&&clock()<lock.schedule.settlementCutoff*1000;
 return {
  scope:'read-only-repaid-loan-reconciliation' as const,
  state:direct?'direct-release-window-open' as const:'missed-release-requires-escrow-recovery' as const,
  repaymentVerified:true as const,
  settlementBlock:verified.settlementBlock.toString(),
  settlementBlockHash:verified.settlementBlockHash,
  zcashTip:latest.tipHeight,
  releaseExpiryHeight:lock.schedule.releaseExpiryHeight,
  maturityHeight:lock.schedule.maturityHeight,
  defaultMatured:latest.tipHeight>=lock.schedule.maturityHeight,
  trust,
  collateralSpendStatus:'not-checked' as const,
  escrowRecoveryVerified:false as const,
  signingEnabled:false as const,
  broadcastEnabled:false as const,
  publicDepositsEnabled:false as const,
 };
}
