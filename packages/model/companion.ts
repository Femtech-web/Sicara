export type CompanionSession={version:2;paired:true;scope:'local-setup';network:'zcash-testnet';keys:'not-created'|'locked'|'recovery-only';walletReady:false;depositsEnabled:false;signingEnabled:false};
export function parseCompanionSession(value:unknown):CompanionSession{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Invalid companion response');
 const v=value as Record<string,unknown>;
 if(Object.keys(v).sort().join(',')!=='depositsEnabled,keys,network,paired,scope,signingEnabled,version,walletReady'||v.version!==2||v.paired!==true||v.scope!=='local-setup'||v.network!=='zcash-testnet'||!['not-created','locked','recovery-only'].includes(String(v.keys))||v.walletReady!==false||v.depositsEnabled!==false||v.signingEnabled!==false)throw new Error('Unexpected companion authority');
 return v as CompanionSession;
}
