/** Connected browser wallets as borrower and lender. Shared by the browser and the local verifier. */
import {parseAbi} from 'viem';
export const walletStages=['lender-permission','lender-supply','register','borrow','repay-permission','repay','request-settlement','settle','lender-withdraw'] as const;
export const lenderStages:readonly WalletStage[]=['lender-permission','lender-supply','lender-withdraw'];
export type WalletStage=typeof walletStages[number];
export const walletPoolAbi=parseAbi([
 'struct Eligibility {bytes32 loanId;address borrower;bytes32 claim;bytes32 custodyKey;bytes32 root;bytes32 snapshotBlock;uint64 snapshotHeight;bytes32 proofHash;uint64 validUntil;}',
 'function supply(bytes32 offerId,bytes32 input,bytes proof)',
 'function withdrawAll(bytes32 offerId)',
 'function commonCeiling() view returns (uint64)',
 'function positionState(bytes32 id) view returns (address lender,bytes32 loanId,bytes32 available,bytes32 earned)',
 'function registerAndMatch(Eligibility a,bytes signature,bytes32 offerId)',
 'function borrow(bytes32 id,bytes32 amount,bytes proof)',
 'function repay(bytes32 id,bytes32 amount,bytes proof)',
 'function requestSettlement(bytes32 id) returns (bytes32)',
 'function finalizeSettlement(bytes32 id,bool repaid,bytes proof)',
 'function policyHash() view returns (bytes32)',
 'function maximumPrincipal() view returns (uint64)',
 'function loanState(bytes32 id) view returns (address borrower,bytes32 capacity,bytes32 debt,bytes32 borrowed,bytes32 repaid,bytes32 settlementHandle,bool settled)',
]);
export const walletTokenAbi=parseAbi(['function setOperator(address operator,uint48 until)']);
export type WalletEligibility={loanId:`0x${string}`;borrower:`0x${string}`;claim:`0x${string}`;custodyKey:`0x${string}`;root:`0x${string}`;snapshotBlock:`0x${string}`;snapshotHeight:number;proofHash:`0x${string}`;validUntil:number};
export type WalletAction={stage:WalletStage;pool:`0x${string}`;token:`0x${string}`;loanId:`0x${string}`;offerId:`0x${string}`;pendingHash?:`0x${string}`;attested?:{eligibility:WalletEligibility;signature:`0x${string}`}};
export type WalletRole='borrower'|'lender';
export type WalletState={address:`0x${string}`|null;lender?:`0x${string}`|null;action:WalletAction|null;loan:{pool:`0x${string}`;loanId:`0x${string}`;offerId?:`0x${string}`}|null;deadlines?:{repayBy:number;settleBy:number}};
export const walletBindingMessage=(session:string,address:string,role:WalletRole='borrower')=>`Sicara localhost test\nUse this wallet as the ${role} for private loan ${session}.\nWallet: ${address.toLowerCase()}\nNetwork: Sepolia\nThis signature moves no funds.`;
const address=(v:unknown)=>typeof v==='string'&&/^0x[a-fA-F0-9]{40}$/.test(v),bytes32=(v:unknown)=>typeof v==='string'&&/^0x[a-fA-F0-9]{64}$/.test(v);
export function parseWalletState(value:unknown):WalletState{
 const v=value as WalletState;if(!v||typeof v!=='object'||Object.keys(v).filter(k=>k!=='deadlines'&&k!=='lender').sort().join(',')!=='action,address,loan'||v.deadlines!==undefined&&(!Number.isSafeInteger(v.deadlines?.repayBy)||!Number.isSafeInteger(v.deadlines?.settleBy))||v.address!==null&&!address(v.address)||v.lender!==undefined&&v.lender!==null&&!address(v.lender))throw new Error('Invalid wallet state');
 if(v.loan!==null&&(!v.loan||!address(v.loan.pool)||!bytes32(v.loan.loanId)))throw new Error('Invalid wallet loan');
 if(v.action!==null){const a=v.action;if(!a||!walletStages.includes(a.stage)||!address(a.pool)||!address(a.token)||!bytes32(a.loanId)||!bytes32(a.offerId)||a.pendingHash!==undefined&&!bytes32(a.pendingHash))throw new Error('Invalid wallet action');
  if(a.attested!==undefined&&(a.stage!=='register'||!a.attested.eligibility||a.attested.eligibility.loanId!==a.loanId||!/^0x[a-f0-9]{130}$/i.test(a.attested.signature)))throw new Error('Invalid loan approval');}
 return v;
}
