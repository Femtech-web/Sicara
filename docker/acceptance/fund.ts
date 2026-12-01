/** Sends bounded test ZEC from the finished test wallet to a new loan's funding address.
 * Only reads the source session. The cumulative ledger enforces the owner's approved limit. */
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {sweepBalance,sweepMove,sweepSend,sweepStatus,type Sweep} from '../../packages/loan/wallet-sweep';
const root=resolve(import.meta.dirname,'../..'),binary=join(root,'.local/native-target/release/sicara-native'),base=join(root,'.local/acceptance');
// Owner approvals, cumulative: 0.7 test ZEC (4 Nov), then 0.22 for the maximum-loan rehearsal (5 Nov), on top of the 0.63415 already spent, then 0.22 for one loan through the new app (24 Nov).
const limit=107_415_000,source='25e70566eceb4a388aafd63ca9a8248b',birthday=4_579_970;
async function main(){
 const [action,label,to,amountText,...extra]=process.argv.slice(2);if(extra.length%2||!['balance','send','status','move'].includes(action))throw new Error('Use balance | send LABEL ADDRESS ZATS [ADDRESS ZATS...] | status LABEL | move SESSION');
 const spendingKey=String(JSON.parse(await readFile(join(root,'.local/isolated-live',source,'client/funding.json'),'utf8')).spendingKey);
 const s=(name:string):Sweep=>({binary,dir:join(base,'funding',name),birthday,key:{spendingKey}});
 await mkdir(join(base,'funding'),{recursive:true,mode:0o700});
 if(action==='balance'){const b=await sweepBalance(s('balance'));console.log(JSON.stringify({address:b.address,spendableZats:b.spendableZats.toString()}));return;}
 // Moving the funds to a newer wallet of the owner's is not spending, so it is recorded apart from the limit.
 // Each round moves the three largest notes; wait for ten confirmations before the next, or it sees them unspent.
 if(action==='move'){
  if(!/^[a-f0-9]{32}$/.test(label??'')||label===source||to!==undefined)throw new Error('Use move SESSION');
  const target=String(JSON.parse(await readFile(join(root,'.local/isolated-live',label,'public/funding.json'),'utf8')).address),path=join(base,'funding-moves.json');
  let moves:{from:string;to:string;round:string;amount:number;fee:number;txid:string;at:number}[]=[];try{moves=JSON.parse(await readFile(path,'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  const round=`move-${moves.length+1}`,sent=await sweepMove(s(round),target);
  moves.push({from:source,to:label,round,amount:sent.amountZats,fee:sent.feeZats,txid:sent.txid,at:Math.floor(Date.now()/1000)});await writeFile(path,JSON.stringify(moves,null,2),{mode:0o600});
  console.log(JSON.stringify({round,moved:sent.amountZats,feeZats:sent.feeZats,txid:sent.txid}));return;
 }
 if(!/^[a-z0-9-]{1,32}$/.test(label??''))throw new Error('Invalid label');
 if(action==='status'){console.log(JSON.stringify(await sweepStatus(s(label))));return;}
 const path=join(base,'funding-ledger.json');let ledger:Record<string,{amount:number;fee:number;txid:string;to:string}>={};
 try{ledger=JSON.parse(await readFile(path,'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 const also=extra.flatMap((v,i)=>i%2?[]:[{to:v,amountZats:Number(extra[i+1])}]),amount=Number(amountText)+also.reduce((n,p)=>n+p.amountZats,0),spent=Object.entries(ledger).filter(([k])=>k!==label).reduce((n,[,v])=>n+v.amount+v.fee,0);
 if(!Number.isSafeInteger(amount)||spent+amount+25_000>limit)throw new Error('This transfer would pass the approved test ZEC limit');
 const sent=await sweepSend(s(label),to,Number(amountText),also);ledger[label]={amount,fee:sent.feeZats,txid:sent.txid,to};await writeFile(path,JSON.stringify(ledger,null,2),{mode:0o600});
 console.log(JSON.stringify({label,txid:sent.txid,feeZats:sent.feeZats,totalDebitedZats:spent+amount+sent.feeZats,limitZats:limit}));
}
void main().catch(e=>{console.error(e instanceof Error&&e.message.length<200?e.message:'Funding stopped; check the saved transaction before retrying.');process.exitCode=1;});
