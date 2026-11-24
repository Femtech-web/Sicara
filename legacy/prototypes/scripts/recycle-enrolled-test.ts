/** Reuse ONLY verified ordinary returns. Shares/custody notes are never spent here. */
import {join,resolve} from 'node:path';
import {privateRead,openVault,privateSave,privateDirectory} from '../../../packages/custody/companion-vault';
import {readEnrolledSetup} from '../../../packages/loan/enrolled-test-setup';
import {journalOperation} from '../../../packages/custody/loan-journal';
import {loanNative} from '../../../packages/signing/loan-native';
import {OperationJournal} from '../../v1/services/zcash/operation-journal';
async function main(){
 const [mode,...extra]=process.argv.slice(2);if(extra.length||!['--check','--send'].includes(mode))throw new Error('Use --check/--send');const root=resolve(import.meta.dirname,'../../..'),s=await readEnrolledSetup(root,'enrolled-browser-20261103');if(s.session!=='25e70566eceb4a388aafd63ca9a8248b')throw new Error('Unapproved target');
 const source=(id:string)=>join(root,'.local/isolated-live',id),read=async(path:string)=>JSON.parse((await privateRead(path,2_000_000)).toString());
 const receiver=(await read(join(source(s.session),'public/funding.json'))).address;if(receiver!=='utest1dvwsyxl2wjcs224myka9w4xun4axvlhuexhldmpmxus3484cgx8mg3g6624r3etn9nq4gfcmjfr62vptnr9x2u3lqnlph9z0ky40d7wg')throw new Error('Funding receiver changed');
 const plan=[{kind:'paid-complete',source:'4836ef20bfc06f4d13557e060973804b',scenario:'default',debit:210000,received:195000},{kind:'paid-refund',source:'2fb00ded941be9b6998045999a359576',scenario:'release',debit:90000,received:80000}];
 const grants=new OperationJournal(join(root,'.local/enrolled-funding-journal')),grantKey='refund-165494cf-fd2c-4279-9b90-22c1aec5c8d9';
 // Check a prior grant binding BEFORE scanning: an uncertain send on either funding
 // route cannot be bypassed by choosing this alternative.
 const binding={kind:'owner-approved-enrolled-recycled-funding-20261103',loan:s.session,to:receiver,maximumDebitZats:'300000',plan:JSON.stringify(plan)},existing=await grants.get(grantKey);if(existing&&JSON.stringify(existing.binding)!==JSON.stringify(binding))throw new Error('Funding grant already bound to another route');
 for(const p of plan){
  // Only published receipts from completed paid returns and current chain scans.
  const report=await read(join(source(p.source),'public',p.scenario+'-backup-return-confirmed.json'));if(report.session!==p.source||report.escrowSpent!==true||report.recipientReceivedChangeAndRefund!==true||report.publicDepositsEnabled!==false)throw new Error('Completed paid return required');
  await loanNative(root,{action:'scan',session:p.source,scenario:'funding'});
  const scan=await read(join(source(p.source),'client/funding-scan.json')),split=await read(join(source(p.source),'client/funding-split.json'));
  const expected=[{txid:report.refundTxid,value:'90000'},...(p.kind==='paid-complete'?[{txid:report.transitionTxid,value:'85000'},{txid:split.txid,value:'35000'}]:[])];
  // If already sent, preserve its exact packet; native send reconciles it on chain.
  const packetPath=join(source(s.session),'client',`fresh-${p.kind}-packet.json`);let hasPacket=false;try{await privateRead(packetPath,2_000_000);hasPacket=true;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  if(!hasPacket)for(const note of expected)if(scan.notes.filter((n:{txid:string;value:string;spent:boolean})=>n.txid===note.txid&&n.value===note.value&&n.spent===false).length!==1)throw new Error('Ordinary return unavailable');
 }
 if(mode==='--check'){console.log(JSON.stringify({session:s.session,ordinaryReturnsVerified:true,maximumDebitZats:300000,receivedZats:275000,broadcast:false}));return;}
 await grants.bind(grantKey,binding);
 const vault=s.profiles.client,password=await privateRead(join(vault,'isolated-test-password')),identity=await openVault(vault,password);password.fill(0);const home=join(vault,'loans',s.session,'custody'),receipts=[];
 try{for(const p of plan){const packetPath=join(source(s.session),'client',`fresh-${p.kind}-packet.json`);let ready=false;try{await privateRead(packetPath,2_000_000);ready=true;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  if(!ready)await journalOperation(home,identity,{action:'authorized-completed-note-funding-prepare',plan:p},()=>loanNative(root,{action:'fresh-transfer-prepare',session:s.session,source:p.source,scenario:p.kind}));
  const sent=await journalOperation(home,identity,{action:'authorized-completed-note-funding-send',kind:p.kind},()=>loanNative(root,{action:'fresh-send',session:s.session,scenario:p.kind},true));receipts.push({kind:p.kind,txid:sent.txid,debitZats:p.debit,receivedZats:p.received});
 }
 const state=await grants.get(grantKey);if(!state)throw new Error('Grant missing');await grants.save(grantKey,{...state,state:'broadcast'});await privateDirectory(join(root,'.local/evidence'));await privateSave(join(root,'.local/evidence/enrolled-recycled-funding-20261103.json'),JSON.stringify({session:s.session,maximumDebitZats:300000,totalDebitZats:300000,receivedZats:275000,receipts,publicDepositsEnabled:false}));console.log(JSON.stringify({session:s.session,receipts,maximumDebitZats:300000,publicDepositsEnabled:false}));
 }finally{identity.destroy();}
}
void main().catch(()=>{console.error('Verified-return funding stopped. Preserve both source sessions and the fresh client journal; do not reset or substitute notes.');process.exitCode=1;});
