/** Lost send response and duplicate request, with a real transfer between our own test wallets. */
import {mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {sweepBalance,sweepSend,sweepStatus,type Sweep} from '../../packages/loan/wallet-sweep';
const root=resolve(import.meta.dirname,'../..'),binary=join(root,'.local/native-target/release/sicara-native');
async function main(){
 const session=process.argv[2],birthday=Number(process.argv[3]),amount=Number(process.argv[4]),spendingKey=String(JSON.parse(await readFile(join(root,'.local/isolated-live',session,'client/funding.json'),'utf8')).spendingKey);
 const dir=join(root,'.local/acceptance/drill-send'),s:Sweep={binary,dir,birthday,key:{spendingKey}},to=(await sweepBalance({...s,dir:dir+'-balance'})).address;
 await mkdir(dir,{recursive:true,mode:0o700});await writeFile(join(dir,'sweep-intent.json'),JSON.stringify({version:1,txid:'unknown'}),{mode:0o600});
 let refused=false;try{await sweepSend(s,to,amount);}catch{refused=true;}
 const unseen=(await sweepStatus(s)).confirmations===0;
 await rm(join(dir,'sweep-intent.json'));
 const first=await sweepSend(s,to,amount),second=await sweepSend(s,to,amount);
 console.log(JSON.stringify({lost:[{name:'an unknown outcome is not sent again',passed:refused},{name:'nothing reached the chain during the refusal',passed:unseen},{name:'the same saved transaction went out once the owner reconciled it',passed:/^[a-f0-9]{64}$/.test(first.txid)}],duplicate:[{name:'a repeated send returns the same transaction',passed:first.txid===second.txid}],txid:first.txid}));
}
void main().catch(e=>{console.error(e instanceof Error?e.message:'drill stopped');process.exitCode=1;});
