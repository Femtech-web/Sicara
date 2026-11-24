import test from 'node:test';
import assert from 'node:assert/strict';
import {checkEscrowImport,type EscrowBundle} from '../../../packages/signing/lender-claim';
import {checkEscrowPolicy,type EscrowPolicy} from '../../../packages/signing/escrow-admission';
import {parseEnrolledRequest} from '../../../packages/participant/enrolled-http';
const hex=(c:string,n=64)=>c.repeat(n);
const own={id:'a'.repeat(32),mode:'testnet-default',digest:hex('1'),custodyKey:hex('2'),escrowViewing:hex('3',192),lenderPublicKey:`02${hex('4')}`,minimumZats:21_000_000,frozen:{maturity:500}};
const market={pool:`0x${'a'.repeat(40)}`,loanId:`0x${'b'.repeat(64)}`};
const trust='trusted-single-server-test-only';
const bundle=(job:object={},policy:object={},binding:object={}):EscrowBundle=>({
 job:{id:'c'.repeat(32),mode:'testnet-escrow-unpaid',digest:hex('5'),nullifier:hex('6'),custodyKey:hex('3'),anchor:hex('7'),expiry:0,minimumZats:21_000_000,...job},
 policy:{version:1,job:'c'.repeat(32),mode:'testnet-escrow-unpaid',trust,digest:hex('5'),nullifier:hex('6'),escrowKey:hex('3'),anchor:hex('7'),anchorHeight:600,anchorHash:hex('8'),transitionTxid:hex('9'),maturity:500,escrowFvk:hex('3',192),binding:{custodyKey:`0x${hex('2')}`,...market,...binding},secondOperator:{evidenceHeight:603},...policy} as EscrowPolicy,
});
const check=(b:EscrowBundle)=>checkEscrowImport(b,own,market,hex('3'),trust);

test('a signer accepts an escrow claim only if it matches its own frozen loan',()=>{
 assert.doesNotThrow(()=>check(bundle()));
 for(const [wrong,why] of [
  [bundle({mode:'testnet-escrow-paid'}),'a job and its policy must name the same outcome'],
  [bundle({mode:'testnet-default'},{mode:'testnet-default'}),'only escrow outcomes'],
  [bundle({},{escrowKey:hex('e')}),'another escrow key'],
  [bundle({},{escrowFvk:hex('e',192)}),'other viewing material'],
  [bundle({},{maturity:501}),'a changed schedule'],
  [bundle({},{trust:'cross-checked-trusted-rpc'}),'a different trust policy'],
  [bundle({minimumZats:100_000}),'a changed minimum'],
  [bundle({},{secondOperator:undefined}),'no second operator'],
  [bundle({},{},{pool:`0x${'f'.repeat(40)}`}),'another market'],
  [bundle({},{},{custodyKey:`0x${hex('e')}`}),'another loan'],
  [bundle({expiry:9}),'a changed expiry'],
  [bundle({frozen:{}}),'a frozen record'],
 ] as const)assert.throws(()=>check(wrong as EscrowBundle),Error,why);
});

test('a default claim stays lender-and-cosigner only',()=>{
 const b=bundle(),job={id:'c'.repeat(32),mode:'testnet-escrow-unpaid',digest:hex('5'),nullifier:hex('6'),custodyKey:hex('3'),anchor:hex('7'),expiry:0};
 const policy={...b.policy,escrowFvk:`${hex('3')}${hex('d',128)}`};
 for(const role of ['lender','cosigner'])assert.doesNotThrow(()=>checkEscrowPolicy(policy,job,role,'cosigner'));
 assert.throws(()=>checkEscrowPolicy(policy,job,'client','cosigner'),/binding mismatch/,'the borrower cannot sign the lender claim');
 assert.throws(()=>checkEscrowPolicy(policy,job,'lender','lender'),/binding mismatch/);
});

test('only the right primary builds and finishes each signature',()=>{
 const job='c'.repeat(32),commitments={aa:'bb',cc:'dd'},pack={action:'package',job,partner:'cosigner',commitments};
 assert.doesNotThrow(()=>parseEnrolledRequest(pack,'client'));
 assert.doesNotThrow(()=>parseEnrolledRequest(pack,'lender','escrow'));
 assert.throws(()=>parseEnrolledRequest(pack,'lender'),/Wrong enrolled signing role/,'lender is not primary on custody');
 assert.doesNotThrow(()=>parseEnrolledRequest(pack,'client','escrow'),'the borrower leads its own refund; admission refuses it on a claim');
 assert.throws(()=>parseEnrolledRequest(pack,'cosigner','escrow'),/Wrong enrolled signing role/);
 assert.doesNotThrow(()=>parseEnrolledRequest({action:'commit',job,partner:'cosigner'},'cosigner','escrow'));
});
