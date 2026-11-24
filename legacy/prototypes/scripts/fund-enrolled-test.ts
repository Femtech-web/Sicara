/** A new one-use grant: at most 0.003 TAZ INCLUDING the actual selected fee. */
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {readEnrolledSetup} from '../../../packages/loan/enrolled-test-setup';
import {privateRead,privateSave,privateDirectory} from '../../../packages/custody/companion-vault';
import {TestnetWallet} from '../../v1/services/zcash/sidecar-client';
import {OperationJournal} from '../../v1/services/zcash/operation-journal';
import {refundMemo} from '../../v1/services/zcash/worker-wallet';
const grant='165494cf-fd2c-4279-9b90-22c1aec5c8d9';
async function main(){
 const [name,mode,...extra]=process.argv.slice(2);if(extra.length||!['--check','--send'].includes(mode))throw new Error('Use NAME --check/--send');const root=resolve(import.meta.dirname,'../../..'),s=await readEnrolledSetup(root,name);
 // This exact session/address was approved by the owner in this chat. Another
 // preparation cannot consume this grant, even before its journal is created.
 if(s.session!=='25e70566eceb4a388aafd63ca9a8248b')throw new Error('Unapproved test session');
 const pub=join(root,'.local/isolated-live',s.session,'public'),p=JSON.parse((await privateRead(join(pub,'funding.json'))).toString()),to=p.address;
 if(to!=='utest1dvwsyxl2wjcs224myka9w4xun4axvlhuexhldmpmxus3484cgx8mg3g6624r3etn9nq4gfcmjfr62vptnr9x2u3lqnlph9z0ky40d7wg')throw new Error('Funding destination changed');
 const hash=async(path:string)=>createHash('sha256').update(await readFile(path)).digest('hex'),binary=join(root,'.local/zcash/bin/enrolled-funder'),build=JSON.parse((await privateRead(join(root,'.local/zcash/enrolled-funder-build.json'))).toString());
 if(build.maximumDebitZats!==300000||build.commit!=='0767b30f645be6e7083c1f4e3cb01c19728f1ef9'||build.binarySha256!==await hash(binary)||build.patchSha256!==await hash(join(root,'legacy/v1/services/zcash/patches/enrolled-funding-budget.patch')))throw new Error('Debit-limited helper verification failed');
 const journal=new OperationJournal(join(root,'.local/enrolled-funding-journal')),key='refund-'+grant,amount=240000n,memo=refundMemo(grant),controller=new AbortController();process.once('SIGINT',()=>controller.abort());process.once('SIGTERM',()=>controller.abort());
 const wallet=await TestnetWallet.start({binary,dataDir:join(root,'.local/zcash/wallet'),startupTimeoutMs:300000,signal:controller.signal});
 try{
  const balance=await wallet.balance();if(mode==='--check'){console.log(JSON.stringify({session:s.session,maximumDebitZats:300000,amountZats:amount.toString(),sufficientSpendable:BigInt(String(balance.spendable))>=300000n,broadcast:false}));return;}
  let intent=await journal.bind(key,{kind:'owner-approved-enrolled-test-funding-20261103',loan:s.session,to,amount:amount.toString()});
  if(intent.state==='prepared'){if(balance.synced!==true||BigInt(String(balance.spendable))<300000n)throw new Error('Fresh spendable fee reserve required');intent={...intent,state:'submitting'};await journal.save(key,intent);const sent=await wallet.sendRefund(to,amount,memo);if(typeof sent.txid!=='string'||!/^[a-f0-9]{64}$/.test(sent.txid)||typeof sent.feeZats!=='string'||amount+BigInt(sent.feeZats)>300000n)throw new Error('Funding requires reconciliation');intent={...intent,state:'broadcast',txid:sent.txid};await journal.save(key,intent);await privateDirectory(join(root,'.local/evidence'));await privateSave(join(root,'.local/evidence/enrolled-funding-20261103.json'),JSON.stringify({session:s.session,txid:sent.txid,amountZats:amount.toString(),feeZats:sent.feeZats,totalDebitZats:(amount+BigInt(sent.feeZats)).toString(),maximumDebitZats:300000}));}
  if(intent.state!=='broadcast')throw new Error('Unknown funding outcome: never resend automatically');console.log(JSON.stringify({session:s.session,txid:intent.txid,state:'funding-broadcast',maximumDebitZats:300000,publicDepositsEnabled:false}));
 }finally{await wallet.close();}
}
void main().catch((error:unknown)=>{const m=error instanceof Error?error.message:'';if(['Zcash startup timed out','Zcash sidecar failed to initialize','Zcash sidecar exited','Could not start the configured Zcash sidecar'].includes(m))console.error(m);console.error('Bounded enrolled funding stopped. Preserve the source wallet and funding journal; do not retry an unknown send.');process.exitCode=1;});
