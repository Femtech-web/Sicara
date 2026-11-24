export const recoveryActions=['refresh','transition','prepare','sign','broadcast','confirm'] as const;
export type RecoveryAction=typeof recoveryActions[number];
export type LiveLoan={session:string;scenario:string;pool:string;loanId:string;phase:'unchecked'|'waiting-transition'|'prepare'|'sign'|'broadcast'|'confirm'|'complete'|'blocked';tip:number|null;maturity:number;transitionConfirmations:number;defaultTxid:string;claimTxid:string|null;verifiedAt:number|null;actionsEnabled:boolean;lenderReceiptVerified:boolean;borrowerSurplusVerified:boolean};
export function parseLiveLoan(value:unknown):LiveLoan{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Missing live loan');
 const v=value as Record<string,unknown>;
 const fields=['session','scenario','pool','loanId','phase','tip','maturity','transitionConfirmations','defaultTxid','claimTxid','verifiedAt','actionsEnabled','lenderReceiptVerified','borrowerSurplusVerified'];
 if(Object.keys(v).sort().join(',')!==fields.sort().join(',')||typeof v.session!=='string'||!/^[a-f0-9]{32}$/.test(v.session)||!['release','default','recovery'].includes(String(v.scenario))||!/^0x[a-fA-F0-9]{40}$/.test(String(v.pool))||!/^0x[a-fA-F0-9]{64}$/.test(String(v.loanId))||!['unchecked','waiting-transition','prepare','sign','broadcast','confirm','complete','blocked'].includes(String(v.phase)))throw new Error('Invalid live loan');
 for(const name of ['maturity','transitionConfirmations','tip','verifiedAt']){if(v[name]===null&&['tip','verifiedAt'].includes(name))continue;if(!Number.isSafeInteger(v[name])||Number(v[name])<0)throw new Error('Invalid chain observation');}
 for(const name of ['defaultTxid','claimTxid'])if(!(name==='claimTxid'&&v[name]===null)&&!/^[a-f0-9]{64}$/.test(String(v[name])))throw new Error('Invalid transaction');
 for(const name of ['actionsEnabled','lenderReceiptVerified','borrowerSurplusVerified'])if(typeof v[name]!=='boolean')throw new Error('Invalid verification flag');
 if(v.phase==='complete'&&(v.verifiedAt===null||!v.claimTxid||v.lenderReceiptVerified!==true||v.borrowerSurplusVerified!==true))throw new Error('Unverified completion');
 return v as LiveLoan;
}
