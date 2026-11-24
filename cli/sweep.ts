/** Move your claimed or returned test ZEC to an outside wallet. Runs on your own machine. */
import {readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
import {openVault,privateRead} from '../packages/custody/companion-vault';
import {enrolledRole,enrollmentContext} from '../packages/custody/enrollment';
import {hiddenPassword,confirmLocal} from '../packages/shared/local-prompt';
import {sweepBalance,sweepRequest,sweepSend,type WalletKey} from '../packages/loan/wallet-sweep';
const root=resolve(import.meta.dirname,'..'),binary=join(root,'.local/native-target/release/sicara-native');
async function main(){
 const [profile,address,amount,...extra]=process.argv.slice(2);
 if(extra.length||!/^[a-z0-9-]{1,48}$/.test(profile??'')||(address===undefined)!==(amount===undefined))throw new Error('Use private:sweep PROFILE [ADDRESS ZATOSHIS]');
 const vault=join(root,'.local/companion',profile),loans=await readdir(join(vault,'loans'));if(loans.length!==1)throw new Error('Exactly one joined loan is required');
 const custody=join(vault,'loans',loans[0],'custody'),password=await hiddenPassword('Unlock your vault locally: ');
 let identity:Awaited<ReturnType<typeof openVault>>;try{identity=await openVault(vault,password);}finally{password.fill(0);}
 try{
  const own=await enrolledRole(custody,identity);if(own.role==='cosigner')throw new Error('A co-signer holds no funds here');
  const jobs=await readdir(join(custody,'signing/jobs')),policies=await Promise.all(jobs.map(async j=>JSON.parse((await privateRead(join(custody,'signing/policies',j))).toString()))),birthday=policies.find(p=>p.utxo)?.utxo?.birthday;
  if(!Number.isSafeInteger(birthday))throw new Error('This loan has no wallet history yet');
  const key:WalletKey=own.role==='client'?{spendingKey:String(JSON.parse((await privateRead(join(custody,'live/client/funding.json'))).toString()).spendingKey)}:{lenderSeed:identity.seed.toString('hex'),lenderContext:enrollmentContext(own.enrollment)};
  const s={binary,dir:join(vault,'loans',loans[0],'sweeps',randomBytes(8).toString('hex')),birthday,key},{address:from,spendableZats}=await sweepBalance(s);
  console.log(`Your wallet: ${from}\nSpendable: ${Number(spendableZats)/1e8} test ZEC`);if(!address)return;
  const q=sweepRequest(address,Number(amount));console.log(`Send ${q.amountZats/1e8} test ZEC to:\n${q.to}`);
  await confirmLocal('Type SEND to send this exact amount: ','SEND');
  const sent=await sweepSend(s,q.to,q.amountZats);console.log(`Sent. Transaction ${sent.txid}, fee ${sent.feeZats/1e8} test ZEC.`);
 }finally{identity.destroy();}
}
void main().catch(e=>{console.error(e instanceof Error&&e.message.length<200?e.message:'Transfer stopped. Check the transaction before retrying.');process.exitCode=1;});
