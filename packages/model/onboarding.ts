/** Read-only setup evidence, never collateral or signing authority. */
export type UserOnboarding={version:1;mode:'user-owned';network:'zcash-testnet';keyOwnership:'locally-unlocked';backup:'required'|'verified';loan:string|null;enrollment:'not-selected'|'required'|'confirmed'|'review-required';chainPolicy:'not-configured'|'strict'|'test-only';chainVerified:false;independentOperatorsVerified:false;depositsEnabled:false;signingEnabled:false};
export function parseUserOnboarding(value:unknown):UserOnboarding{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Invalid wallet onboarding');
 const v=value as UserOnboarding;
 if(Object.keys(v).sort().join(',')!=='backup,chainPolicy,chainVerified,depositsEnabled,enrollment,independentOperatorsVerified,keyOwnership,loan,mode,network,signingEnabled,version'||v.version!==1||v.mode!=='user-owned'||v.network!=='zcash-testnet'||v.keyOwnership!=='locally-unlocked'||!['required','verified'].includes(v.backup)||!(v.loan===null||typeof v.loan==='string'&&/^[a-f0-9]{32}$/.test(v.loan))||!['not-selected','required','confirmed','review-required'].includes(v.enrollment)||!['not-configured','strict','test-only'].includes(v.chainPolicy)||v.chainVerified!==false||v.independentOperatorsVerified!==false||v.depositsEnabled!==false||v.signingEnabled!==false)throw new Error('Unexpected onboarding authority');
 if((v.loan===null)!==(v.enrollment==='not-selected')||v.enrollment!=='confirmed'&&v.chainPolicy!=='not-configured')throw new Error('Inconsistent wallet onboarding');
 return v;
}
