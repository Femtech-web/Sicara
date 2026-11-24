import test from 'node:test';
import assert from 'node:assert/strict';
import {checkEscrowPolicy,type EscrowPolicy} from '../../../packages/signing/escrow-admission';
test('escrow admission binds the outcome, signer group, note, maturity and public escrow viewing key',()=>{
 const p={version:1,job:'11'.repeat(16),mode:'testnet-escrow-paid',trust:'trusted-single-server-test-only',digest:'22'.repeat(32),nullifier:'33'.repeat(32),escrowKey:'44'.repeat(32),anchor:'55'.repeat(32),anchorHeight:200,anchorHash:'66'.repeat(32),transitionTxid:'77'.repeat(32),maturity:100,escrowFvk:'44'.repeat(32)+'88'.repeat(64)} as EscrowPolicy;
 const j={id:p.job,mode:p.mode,digest:p.digest,nullifier:p.nullifier,custodyKey:p.escrowKey,anchor:p.anchor,expiry:0};
 assert.doesNotThrow(()=>checkEscrowPolicy(p,j,'client','cosigner'));assert.doesNotThrow(()=>checkEscrowPolicy(p,j,'cosigner','cosigner'));
 for(const [role,partner] of [['lender','cosigner'],['client','lender']])assert.throws(()=>checkEscrowPolicy(p,j,role,partner));
 for(const changed of [{mode:'testnet-escrow-unpaid'},{expiry:1},{nullifier:'99'.repeat(32)},{custodyKey:'99'.repeat(32)}])assert.throws(()=>checkEscrowPolicy(p,{...j,...changed},'client','cosigner'));
 assert.throws(()=>checkEscrowPolicy({...p,anchorHeight:99},j,'client','cosigner'));assert.throws(()=>checkEscrowPolicy({...p,escrowFvk:'99'.repeat(96)},j,'client','cosigner'));
 const unpaid={...p,mode:'testnet-escrow-unpaid' as const};assert.doesNotThrow(()=>checkEscrowPolicy(unpaid,{...j,mode:unpaid.mode},'lender','cosigner'));assert.throws(()=>checkEscrowPolicy(unpaid,{...j,mode:unpaid.mode},'client','cosigner'));
});
