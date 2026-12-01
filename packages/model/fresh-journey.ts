import {parseWalletState,type WalletState} from './wallet-loan';
export const freshActions=['retry-verification','resume-approved','refresh','fund-wallet','deposit','borrow','resume-borrow','repay','settle','return','confirm-return','withdraw','reconcile-preparation','run-default','claim-escrow','recover-paid'] as const;
export type FreshAction=typeof freshActions[number];
export const freshPhases=['fund-wallet','funding-pending','deposit','deposit-pending','ready','borrowed','repaid','settlement-pending','settled','return-pending','returned','complete','blocked','awaiting-approval','verification-pending','wallet-action','default-waiting','default-sent','defaulted','claim-sent','claimed','recovery-sent','refund-sent'] as const;
export type FreshPhase=typeof freshPhases[number];
export type FreshJourney={session:string;name:string;phase:FreshPhase;step:string;depositTxid:string|null;returnTxid:string|null;pool:string|null;maturity:number|null;expiry:number|null;verifiedAt:number|null;actionsEnabled:boolean;roleLocalSigning:true;independentOperators:false;setup?:'fresh-enrollment'|'user-enrollment';fundingAddress?:string;verification?:{resume:'borrow'|'return'};approval?:{purpose:'deposit'|'default'|'return'|'refund';id:string};wallet?:WalletState;collateralZats?:number;claimTxid?:string;refundTxid?:string;anchorEvidence?:{operators:string[];height:number;evidenceHeight:number;evidenceBlock:string;root:string}};
export function parseFreshJourney(value:unknown):FreshJourney{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Invalid private journey');const v=value as Record<string,unknown>;
 const fields=['session','name','phase','step','depositTxid','returnTxid','pool','maturity','expiry','verifiedAt','actionsEnabled','roleLocalSigning','independentOperators',...(v.setup!==undefined?['setup','fundingAddress']:[]),...(v.approval!==undefined?['approval']:[]),...(v.verification!==undefined?['verification']:[]),...(v.wallet!==undefined?['wallet']:[]),...(v.anchorEvidence!==undefined?['anchorEvidence']:[]),...(v.collateralZats!==undefined?['collateralZats']:[]),...(v.claimTxid!==undefined?['claimTxid']:[]),...(v.refundTxid!==undefined?['refundTxid']:[])];
 if(Object.keys(v).sort().join(',')!==fields.sort().join(',')||!/^[a-f0-9]{32}$/.test(String(v.session))||!/^[a-z0-9-]{1,48}$/.test(String(v.name))||!(freshPhases as readonly string[]).includes(String(v.phase))||typeof v.step!=='string'||v.step.length>160||/fvk|keyPackage|privateKey|spendingKey|rawTransaction/i.test(v.step)||v.roleLocalSigning!==true||v.independentOperators!==false||typeof v.actionsEnabled!=='boolean')throw new Error('Invalid private journey');
 for(const key of ['depositTxid','returnTxid'])if(v[key]!==null&&!/^[a-f0-9]{64}$/.test(String(v[key])))throw new Error('Invalid journey transaction');
 for(const key of ['claimTxid','refundTxid'])if(v[key]!==undefined&&!/^[a-f0-9]{64}$/.test(String(v[key])))throw new Error('Invalid journey transaction');
 if(v.pool!==null&&!/^0x[a-fA-F0-9]{40}$/.test(String(v.pool)))throw new Error('Invalid journey market');
 for(const key of ['maturity','expiry','verifiedAt'])if(v[key]!==null&&(!Number.isSafeInteger(v[key])||Number(v[key])<1))throw new Error('Invalid journey observation');
 if(v.setup!==undefined&&(!['fresh-enrollment','user-enrollment'].includes(String(v.setup))||typeof v.fundingAddress!=='string'||!/^utest1[023456789acdefghjklmnpqrstuvwxyz]{50,500}$/.test(v.fundingAddress)))throw new Error('Invalid enrolled funding address');
 if(v.approval!==undefined){const a=v.approval as Record<string,unknown>;if(v.setup===undefined||v.phase!=='awaiting-approval'||!a||Object.keys(a).sort().join(',')!=='id,purpose'||!['deposit','default','return','refund'].includes(String(a.purpose))||!new RegExp(a.purpose==='deposit'?'^[a-f0-9]{64}$':'^[a-f0-9]{32}$').test(String(a.id)))throw new Error('Invalid local approval');}
 if(v.verification!==undefined){const pending=v.verification as Record<string,unknown>;if(v.phase!=='verification-pending'||!pending||Object.keys(pending).join(',')!=='resume'||!['borrow','return'].includes(String(pending.resume)))throw new Error('Invalid verification retry');}
 if(v.wallet!==undefined){if(v.setup===undefined)throw new Error('Wallet borrowing requires enrolled keys');parseWalletState(v.wallet);}
 if(v.phase==='wallet-action'&&!(v.wallet as WalletState|undefined)?.action)throw new Error('Missing wallet action');
 if(v.phase==='verification-pending'&&!v.verification)throw new Error('Missing verification retry');
 if(v.phase==='awaiting-approval'&&!v.approval)throw new Error('Missing local approval');
 if(v.phase==='complete'&&(!v.returnTxid||!v.pool||!v.verifiedAt))throw new Error('Missing journey evidence');
 return v as FreshJourney;
}
