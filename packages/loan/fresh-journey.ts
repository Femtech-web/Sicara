/** Pinned local test lifecycle. Peer shares are used only by separate role processes. */
import {spawn,execFile} from 'node:child_process';
import {appendFile,readFile,open,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {loanNative} from '../signing/loan-native';
import {promisify} from 'node:util';
import {signJob} from '../signing/sign-job';
import {assertUnsignedPreparation,archiveEnrolledPreparation,archiveUnsignedPreparation} from './unpledged-preparation';
import {CommonCeilingSettlementVerifier} from '../verification/lock-settlement';
import {rpcOutage,VerificationUnavailable} from '../verification/chain-verification';
import {LocalApprovalRequired} from '../signing/enrolled-approval';
import type {enrolledBackend} from './enrolled-backend';
import type {FreshJourney,FreshAction,FreshPhase} from '../model/fresh-journey';
import {verifyWalletBinding,verifyWalletTx,walletChainClient,WalletTxFailed} from './wallet-borrower';
import {lenderStages,walletPoolAbi,type WalletAction,type WalletRole,type WalletStage} from '../model/wallet-loan';
import type {Hex,PublicClient} from 'viem';
import {findAnchorEvidence,secondOperator,verifyNoteWithSecondOperator,type AnchorEvidence,type AnchorRequest,type NoteCheck} from '../verification/anchor-evidence';
import {admitUnpaid} from '../signing/unpaid-admission';
import {admitBackup} from '../signing/backup-admission';
import {nativeLockEffects} from '../verification/lock-effects';
import type {ClaimAnchor,ClaimOperations} from '../signing/lender-claim';
export type {ClaimOperations} from '../signing/lender-claim';
export async function freshJourney(root:string,name:string,allow:boolean,enrolled?:Awaited<ReturnType<typeof enrolledBackend>>,options:{myWallet?:boolean;myLender?:boolean;userRun?:boolean;claim?:ClaimOperations;refund?:ClaimOperations;intakeGate?:()=>Promise<void>;noteEvidence?:(q:NoteCheck,signal:AbortSignal)=>Promise<void>;admitBackupTransition?:()=>Promise<string>;chain?:PublicClient;anchorEvidence?:(q:AnchorRequest,signal:AbortSignal)=>Promise<AnchorEvidence|null>;admitTransition?:()=>Promise<string>;retryDelay?:number}={}){
 const dir=join(root,'.local/loan-journeys',name),home=join(root,'.local/private-loans',name);
 const config=JSON.parse(await readFile(join(dir,'config.json'),'utf8'));
 const session=config.session,scenario='default';
 if(!/^[a-z0-9-]{1,48}$/.test(name)||!/^[a-f0-9]{32}$/.test(session)||config.name!==name||config.mode!==(enrolled?'isolated-enrolled-client-test':'isolated-client-test')||enrolled&&enrolled.session!==session)throw new Error('Invalid journey identity');
 const configuredRpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;if(!configuredRpc)throw new Error('Settlement RPC missing');const rpc:string=configuredRpc;
 const source=join(root,'.local/isolated-live',session);
 const fundingSources=config.fundingPlan==='paid-backup-recycle'?[
  ['unpaid-client-return','0260da88cc091b676d731a67351f42ab'],['lender-claim','0260da88cc091b676d731a67351f42ab'],['paid-surplus','2fb00ded941be9b6998045999a359576']
 ]:config.fundingPlan==='returned-service-test'?[
  ['normal-return','a906f4667d314e8bfd1e69b9d6f18e53'],['lender-claim','95323880f2a01e82376a14aecb83362d']
 ]:[['cancellation','1fc0d7dc9576ea3bcab476e23bcce637'],['surplus','95323880f2a01e82376a14aecb83362d']];
 const read=async(role:string,file:string)=>JSON.parse(await readFile(join(source,role,file),'utf8'));
 const exists=async(role:string,file:string)=>{try{await readFile(join(source,role,file));return true;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}};
 let state:FreshJourney;
 try{state=JSON.parse(await readFile(join(dir,'state.json'),'utf8'));if(state.session!==session||state.name!==name)throw new Error('Journey changed');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;state={session,name,phase:'fund-wallet',step:'Prepare the isolated test wallet.',depositTxid:null,returnTxid:null,pool:null,maturity:null,expiry:null,verifiedAt:null,actionsEnabled:allow,roleLocalSigning:true,independentOperators:false};}
 state.actionsEnabled=allow;if(enrolled){state.setup=options.userRun?'user-enrollment':'fresh-enrollment';state.fundingAddress=enrolled.fundingAddress;}
 if(config.minimumZats)state.collateralZats=config.minimumZats+100_000;
 // Immutable once bound. Journeys without this file keep their original test signer.
 const bindingFile=join(dir,'wallet-borrower.json');
 let boundWallet:Hex|null=null;try{boundWallet=JSON.parse(await readFile(bindingFile,'utf8')).address;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 const walletMode=!!enrolled&&(options.myWallet===true||boundWallet!==null);
 if(!enrolled&&(options.myWallet||boundWallet))throw new Error('Wallet borrowing requires enrolled keys');
 const lenderFile=join(dir,'wallet-lender.json');
 let boundLender:Hex|null=null;try{boundLender=JSON.parse(await readFile(lenderFile,'utf8')).address;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 const lenderMode=walletMode&&(options.myLender===true||boundLender!==null);
 if(walletMode)state.wallet={address:boundWallet,action:state.wallet?.action??null,loan:state.wallet?.loan??null,...(state.wallet?.deadlines?{deadlines:state.wallet.deadlines}:{}),...(lenderMode?{lender:boundLender}:{})};
 const save=async()=>{const file=await open(join(dir,'state.tmp'),'w',0o600);try{await file.writeFile(JSON.stringify(state));await file.sync();}finally{await file.close();}await rename(join(dir,'state.tmp'),join(dir,'state.json'));};
 const set=async(step:string,phase?:FreshPhase)=>{state={...state,step,...(phase?{phase}:{})};await save();};
 const native=(action:string,sending=false,extra:Record<string,string>={},signal?:AbortSignal)=>enrolled?enrolled.native(action,sending,extra,signal):loanNative(root,{action,session,...extra},sending,signal);
 async function evm(step:string,signal:AbortSignal,deploy=false,readOnly=false){
  await set(deploy?'Deploying the isolated cUSDC test market.':step==='attest'?'Checking your collateral lock.':`Confirming ${step} on Sepolia.`);
  const execute=()=>new Promise<void>((done,reject)=>{
   const child=spawn('pnpm',['exec','hardhat','run',`scripts/${deploy?'prepare-private-market':'private-lock-loan'}.ts`,'--network','sepolia'],{cwd:join(root,'contracts'),detached:true,env:{...process.env,SICARA_ISOLATED_SESSION:session,SICARA_ISOLATED_SCENARIO:scenario,SICARA_ISOLATED_STEP:step,SICARA_ISOLATED_READ_ONLY:readOnly?'1':'0',...(boundWallet?{SICARA_ISOLATED_WALLET_BORROWER:boundWallet}:{}),...(boundLender?{SICARA_ISOLATED_WALLET_LENDER:boundLender}:{}),...(config.minimumZats?{SICARA_ISOLATED_MINIMUM:String(config.minimumZats)}:{})},stdio:['ignore','pipe','pipe']});
   child.stderr.on('data',b=>{void appendFile(join(dir,'evm-errors.log'),b,{mode:0o600}).catch(()=>{});});
   let bytes=0;const stop=()=>{if(child.pid)try{process.kill(-child.pid,'SIGTERM');}catch{/* Already exited. */}};const timer=setTimeout(stop,240_000);signal.addEventListener('abort',stop,{once:true});child.stdout.on('data',b=>{bytes+=b.length;if(bytes>150_000)stop();});child.once('error',()=>reject(new Error('Sepolia test step unavailable')));child.once('close',code=>{clearTimeout(timer);signal.removeEventListener('abort',stop);if(code===0&&!signal.aborted)done();else reject(new Error('Sepolia test step stopped; preserve packets'));});
  });
  if(enrolled)await enrolled.evm(step,execute);else await execute();
 }
 async function roleSign(purpose:'default'|'return',signal:AbortSignal){
  if(enrolled)return enrolled.roleSign(purpose,signal);
  const {stdout}=await promisify(execFile)(process.execPath,['--import','tsx',join(root,'cli/internal/provision.ts'),session,scenario,name,purpose],{cwd:root,env:{PATH:process.env.PATH,NODE_ENV:'development'},timeout:30_000,maxBuffer:2000,signal});const p=JSON.parse(stdout);if(typeof p.job!=='string'||!/^[a-f0-9]{32}$/.test(p.job)||p.publicDepositsEnabled!==false)throw new Error('Invalid trusted enrollment result');
  const token=async(role:string)=>JSON.parse(await readFile(join(home,role,'http-token'),'utf8'));
  return signJob({home:join(home,'client'),binary:join(root,'.local/native-target/release/sicara-native'),job:p.job,mode:purpose==='default'?'testnet-default':'testnet-paid-return',rpc,cosigner:{url:'http://127.0.0.1:43121',token:await token('cosigner')},lender:{url:'http://127.0.0.1:43122',token:await token('lender')}},signal);
 }
 async function confirmReturn(signal:AbortSignal){const result=await native('confirm-settled-release',false,{scenario},signal);if(result.state==='awaiting-confirmations')return false;if(result.state!=='normal-threshold-return-confirmed'||result.recipientReceiptVerified!==true||result.frozenCollateralSpent!==true)throw new Error('Return receipt not verified');return true;}
 const chain=()=>options.chain??walletChainClient(rpc);
 // Inside the journaled signing tree, so every write goes through the enrolled journal.
 async function saveEvidence(step:string,file:string,update:(value:Record<string,unknown>)=>void){
  await enrolled!.evm(step,async()=>{const path=join(source,'public',file),value=JSON.parse(await readFile(path,'utf8'));update(value);const handle=await open(path+'.tmp','w',0o600);try{await handle.writeFile(JSON.stringify(value,null,2));await handle.sync();}finally{await handle.close();}await rename(path+'.tmp',path);});
 }
 async function walletAction(stage:WalletStage,step:string){
  const report=await read('public',`${scenario}-sepolia.json`),market=await read('public',`${scenario}-market.json`);
  const action:WalletAction={stage,pool:report.pool,token:market.token,loanId:report.loanId,offerId:report.offerId};
  state.wallet={...state.wallet!,action,deadlines:{repayBy:market.repaymentCutoff,settleBy:market.settlementCutoff}};await set(step,'wallet-action');
 }
 // An expired, never-registered market is not a loan: retire it and start a fresh one.
 async function retirePreparation(step:string){
  await enrolled!.evm('archive-preparation',()=>archiveEnrolledPreparation(source,join(dir,'exchange'),join(dir,`unsigned-${Date.now()}`)));
  state.pool=null;state.maturity=null;state.expiry=null;delete state.anchorEvidence;state.wallet={...state.wallet!,action:null,loan:null};delete state.wallet.deadlines;await set(step,'ready');
 }
 async function settleWalletTx(hash:Hex){
  const action=state.wallet?.action;if(!action||!boundWallet)throw new Error('No wallet step is waiting');
  let evidence;
  const lenderStage=lenderStages.includes(action.stage);if(lenderStage&&!boundLender)throw new Error('No lender wallet is bound');
  try{evidence=await verifyWalletTx(chain(),hash,{stage:action.stage,borrower:boundWallet,...(lenderStage?{sender:boundLender!}:{}),pool:action.pool,token:action.token,loanId:action.loanId,offerId:action.offerId,eligibility:action.attested?.eligibility});}
  catch(e){if(e instanceof WalletTxFailed){delete action.pendingHash;delete action.attested;await set(`${e.message}. Try this step again.`);throw e;}await set('Still waiting for your transaction to confirm. Refresh to check again.');throw e;}
  const key=({register:'register',borrow:'borrow','repay-permission':'borrowerPermission',repay:'repay','request-settlement':'requestSettlement',settle:'finalizeSettlement','lender-permission':'lenderPermission','lender-supply':'supply','lender-withdraw':'withdrawPrincipalAndInterest'} as const)[action.stage];
  const flags:Record<string,unknown>={...(action.stage==='register'?{registered:true,eligibility:action.attested?.eligibility}:{}),...(action.stage==='borrow'?{borrowVerified:true}:{}),...(action.stage==='repay'?{repayVerified:true}:{})};
  if(action.stage==='lender-supply'){const position=await chain().readContract({address:action.pool,abi:walletPoolAbi,functionName:'positionState',args:[action.offerId]});if(position[0].toLowerCase()!==boundLender!.toLowerCase())throw new WalletTxFailed('This offer belongs to another lender');flags.supplyVerified=true;flags.lender=boundLender;}
  if(action.stage==='lender-withdraw')flags.lenderWithdrawn=true;
  if(action.stage==='settle'){const loan=await chain().readContract({address:action.pool,abi:walletPoolAbi,functionName:'loanState',args:[action.loanId]});if(loan[6]!==true)throw new WalletTxFailed('Loan is not settled');flags.settlementVerified=true;}
  await saveEvidence(`wallet-${action.stage}`,`${scenario}-sepolia.json`,value=>{Object.assign(value,flags);(value.transactions as Record<string,unknown>)[key]=evidence;});
  if(action.stage==='register'){
   const report=await read('public',`${scenario}-sepolia.json`),market=await read('public',`${scenario}-market.json`);
   const policy=await chain().readContract({address:action.pool,abi:walletPoolAbi,functionName:'policyHash'});
   await enrolled!.evm('wallet-binding',async()=>{const path=join(source,'public',`${scenario}-loan-binding.json`),handle=await open(path+'.tmp','w',0o600);try{await handle.writeFile(JSON.stringify({pool:action.pool,runtimeCodeHash:report.runtimeCodeHash,loanId:action.loanId,borrower:boundWallet,claim:action.attested!.eligibility.claim,custodyKey:report.custodyKey,policy,registrationTx:hash,registrationBlockHash:evidence.blockHash,repaymentCutoff:market.repaymentCutoff,settlementCutoff:market.settlementCutoff},null,2));await handle.sync();}finally{await handle.close();}await rename(path+'.tmp',path);});
   state.wallet={...state.wallet!,action:null,loan:{pool:action.pool,loanId:action.loanId,offerId:action.offerId}};await walletAction('borrow','Loan approved. Borrow with your wallet.');
  }else if(action.stage==='lender-permission')await walletAction('lender-supply','Permission confirmed. Supply the loan from your lender wallet.');
  else if(action.stage==='lender-supply'){state.wallet={...state.wallet!,action:null};await set('Lender funded. Continue to lock your collateral.','ready');
  }else if(action.stage==='lender-withdraw'){
   state.wallet={...state.wallet!,action:null};
   if(state.claimTxid)await set('The lender withdrew any unborrowed cUSDC. This default is complete.','claimed');
   else if((await read('public',`${scenario}-sepolia.json`)).settlementVerified===true)await set('Shielded return verified and the lender withdrew principal plus interest.','complete');
   else await retirePreparation('The unused lender offer was withdrawn. Your collateral stays unpledged; you can try again.');
  }else if(action.stage==='borrow'){state.wallet={...state.wallet!,action:null};await set('Confidential borrowing confirmed from your wallet.','borrowed');
  }else if(action.stage==='repay-permission')await walletAction('repay','Token permission confirmed. Repay with your wallet.');
  else if(action.stage==='repay'){state.wallet={...state.wallet!,action:null};await set('Repayment confirmed from your wallet.','repaid');
  }else if(action.stage==='request-settlement')await walletAction('settle','Closure requested. Confirm the zero-debt proof with your wallet.');
  else{await saveEvidence('wallet-settlement',`${scenario}-loan-binding.json`,value=>{value.settlementTx=hash;});state.wallet={...state.wallet!,action:null};await set('Waiting for confirmed zero-debt settlement.','settlement-pending');}
  state.verifiedAt=Date.now();await save();
 }
 const binary=join(root,'.local/native-target/release/sicara-native');
 const noteStop=(action:string,error:unknown)=>appendFile(join(dir,'stop-reasons.log'),`${new Date().toISOString()} ${action}: ${(error as Error).message}\n`,{mode:0o600}).catch(()=>{});
 function heldNote(scan:{notes?:{cmx:string;height:number;nullifier:string;spent:boolean;value:string}[]}){
  const held=(scan.notes??[]).filter(n=>n.spent===false&&n.value===String(state.collateralZats));
  if(held.length!==1)throw new Error('One confirmed collateral note is required');
  return held[0];
 }
 // Their note checks are the slowest step, so they finish before a market's clock starts.
 async function checkSigners(signal:AbortSignal){
  const scan=await read('client',`${scenario}-scan.json`),note=heldNote(scan);
  await set('Waiting for the other signers to check your collateral.');
  await enrolled!.checkNoteAtPeers({nullifier:note.nullifier,birthday:note.height,toHeight:scan.anchorHeight,toHash:scan.blockHash},signal);
 }
 // Before any market is deployed or collateral is locked; a stale root costs only a rescan.
 async function confirmAnchor(signal:AbortSignal){
  for(let attempt=0;attempt<3&&!signal.aborted;attempt++){
   const scan=await read('client',`${scenario}-scan.json`);
   if(state.anchorEvidence?.root===scan.root)return;
   await set('Confirming the Zcash root with a second operator.');
   const found=await (options.anchorEvidence??findAnchorEvidence)({binary,height:scan.anchorHeight,blockHash:scan.blockHash,root:scan.root},signal);
   if(found){
    const note=heldNote(scan);
    await (options.noteEvidence??verifyNoteWithSecondOperator)({binary,fromHeight:note.height,toHeight:scan.anchorHeight,toHash:scan.blockHash,nullifier:note.nullifier,cmx:note.cmx,noteHeight:note.height},signal);
    state.anchorEvidence={operators:['zec.rocks',secondOperator],...found};await save();
    // Signing services re-verify this themselves; the file only says where to look.
    await enrolled!.evm('anchor-evidence',async()=>{const path=join(source,'public',`${scenario}-anchor-evidence.json`),handle=await open(path+'.tmp','w',0o600);try{await handle.writeFile(JSON.stringify(found));await handle.sync();}finally{await handle.close();}await rename(path+'.tmp',path);});return;}
   await new Promise<void>(done=>{const t=setTimeout(done,options.retryDelay??60_000);signal.addEventListener('abort',()=>{clearTimeout(t);done();},{once:true});});
   await native('scan',false,{scenario},signal);
  }
  throw new VerificationUnavailable();
 }
 // The default is already fully signed and Zcash enforces its maturity. This only decides
 // that it should be sent: Sepolia must prove the debt outstanding after the settlement cutoff.
 async function runDefault(signal:AbortSignal){
  const report=await read('public',`${scenario}-sepolia.json`);
  if(report.repayVerified===true){await set('You repaid this loan, so it cannot default. Close it to get your ZEC back.');return;}
  if(report.transactions?.finalizeResolution===undefined)await evm('resolve',signal);
  const status=await native('unpaid-status',false,{scenario},signal);
  if(Number(status.tip)<Number(status.maturityHeight)){await set(`Loan unpaid. The default can run after Zcash height ${Number(status.maturityHeight).toLocaleString('en-US')}.`,'default-waiting');return;}
  await native('unpaid-audit',false,{scenario},signal);
  let token='';await enrolled!.evm('unpaid-admission',async()=>{token=options.admitTransition?await options.admitTransition():await admitUnpaid(source,session,scenario,'unpaid-transition',new CommonCeilingSettlementVerifier(rpc),nativeLockEffects(binary));});
  await native('unpaid-transition',true,{scenario,admission:token},signal);
  await set('Default sent. Waiting for Zcash to confirm it.','default-sent');
 }
 // Debt stays proven on Sepolia by each signer's own admission; a coordinator cannot supply it.
 async function escrowBundle(exit:ClaimOperations,transitionTxid:string,signal:AbortSignal){
  let found:AnchorEvidence|null=null,anchor:ClaimAnchor|null=null;
  for(let attempt=0;attempt<3&&!found;attempt++){
   if(attempt)await new Promise<void>(done=>{const t=setTimeout(done,options.retryDelay??60_000);signal.addEventListener('abort',()=>{clearTimeout(t);done();},{once:true});});
   anchor=await exit.scan(transitionTxid);found=await (options.anchorEvidence??findAnchorEvidence)({binary,height:anchor.anchorHeight,blockHash:anchor.blockHash,root:anchor.root},signal);
  }
  if(!found)throw new VerificationUnavailable();
  const bundle=await exit.build({transitionTxid,binding:await read('public',`${scenario}-loan-binding.json`),evidenceHeight:found.evidenceHeight});
  await exit.importPeer(bundle);return bundle;
 }
 const defaultConfirmed=(status:Record<string,unknown>)=>status.defaultHeight!==null&&status.defaultHeight!==undefined&&Number(status.defaultHeight)>=1&&Number(status.tip)-Number(status.defaultHeight)+1>=10;
 async function surplusReturned(defaultTxid:string,signal:AbortSignal){await native('scan',false,{scenario:'funding'},signal);const funding=await read('client','funding-scan.json');if((funding.notes as {txid:string;value:string}[]).filter(n=>n.txid===defaultTxid&&n.value==='85000').length!==1)throw new Error('Borrower surplus missing');}
 async function runClaim(signal:AbortSignal){
  const claim=options.claim;if(!claim)throw new Error('This test journey has no lender claim service');
  const transitionTxid=String((await read('public',`${scenario}-frozen-default.json`)).defaultTxid),status=await native('unpaid-status',false,{scenario},signal);
  if(!defaultConfirmed(status)){await set('The default needs ten Zcash confirmations before the lender can claim.');return;}
  const bundle=await escrowBundle(claim,transitionTxid,signal);
  await set('The lender and co-signer are verifying the unpaid debt.');await claim.sign(String(bundle.job.id),signal);
  state.claimTxid=(await claim.send(transitionTxid)).txid;await set('Lender claim sent. Waiting for ten Zcash confirmations.','claim-sent');
 }
 // A repaid loan whose normal return is gone: the same frozen default, then the borrower's refund.
 async function runRecovery(signal:AbortSignal){
  const refund=options.refund;if(!refund)throw new Error('This test journey has no backup return service');
  const verifier=new CommonCeilingSettlementVerifier(rpc),binding=await read('public',`${scenario}-loan-binding.json`);
  await verifier.verify(binding);
  const frozen=await read('public',`${scenario}-frozen-default.json`),status=await native('unpaid-status',false,{scenario},signal);
  if(Number(status.tip)<Number(status.maturityHeight)){await set(`Your direct return is still open. The backup opens at Zcash height ${Number(status.maturityHeight).toLocaleString('en-US')}.`);return;}
  if(status.defaultHeight===null||status.defaultHeight===undefined){
   await native('backup-audit',false,{scenario},signal);
   let token='';await enrolled!.evm('backup-admission',async()=>{token=options.admitBackupTransition?await options.admitBackupTransition():await admitBackup(source,session,scenario,'backup-transition',verifier,nativeLockEffects(binary));});
   await native('backup-transition',true,{scenario,admission:token},signal);
   await set('Backup started. Waiting for ten Zcash confirmations.','recovery-sent');return;
  }
  if(!defaultConfirmed(status)){await set('The backup needs ten Zcash confirmations before your refund.','recovery-sent');return;}
  const bundle=await escrowBundle(refund,String(frozen.defaultTxid),signal);
  await enrolled!.refundApproval(bundle);
  await set('You and the co-signer are verifying the repayment.');await refund.sign(String(bundle.job.id),signal);
  state.refundTxid=(await refund.send(String(frozen.defaultTxid))).txid;await set('Backup refund sent. Waiting for ten Zcash confirmations.','refund-sent');
 }
 async function refresh(signal:AbortSignal){
  if(state.phase==='refund-sent'){
   const frozen=await read('public',`${scenario}-frozen-default.json`),done=await options.refund!.confirm(String(frozen.defaultTxid));
   if(!done.lenderReceiptVerified){await set(`Backup refund has ${done.confirmations} of 10 confirmations.`);return;}
   await surplusReturned(String(frozen.defaultTxid),signal);
   await set('Your collateral came back through the backup: the refund and your surplus are confirmed.','returned');state.verifiedAt=Date.now();await save();return;
  }
  if(state.phase==='claim-sent'){
   const report=await read('public',`${scenario}-frozen-default.json`),done=await options.claim!.confirm(String(report.defaultTxid));
   if(!done.lenderReceiptVerified){await set(`Lender claim has ${done.confirmations} of 10 confirmations.`);return;}
   await surplusReturned(String(report.defaultTxid),signal);
   await set('Default complete: the lender received the minimum and your surplus was returned.','claimed');state.verifiedAt=Date.now();await save();
   if(lenderMode)await walletAction('lender-withdraw','The lender can now withdraw any unborrowed cUSDC.');
   return;
  }
  if(state.phase==='default-sent'){const status=await native('unpaid-status',false,{scenario},signal);if(defaultConfirmed(status))await set('Default confirmed. The minimum collateral is in recovery escrow and your surplus was returned.','defaulted');state.verifiedAt=Date.now();await save();return;}
  if(state.phase==='wallet-action'&&state.wallet?.action?.pendingHash){await settleWalletTx(state.wallet.action.pendingHash);return;}
  if(enrolled&&(state.phase==='fund-wallet'||state.phase==='funding-pending')){if(await enrolled.fundingReady(signal))await set('Your ordinary test funding is confirmed.','deposit');else await set('Waiting for a testnet payment with ten confirmations.','funding-pending');
  }else if(state.phase==='funding-pending'){
   await native('scan',false,{scenario:'funding'},signal);const scan=await read('client','funding-scan.json');
   const good=await Promise.all(fundingSources.map(async([kind])=>{const p=await read('client',`fresh-${kind}-packet.json`);return scan.notes.some((n:{txid:string;spent:boolean})=>n.txid===p.txid&&n.spent===false);}));
   if(good.every(Boolean))await set('Test wallet funding confirmed.','deposit');
  }else if(state.phase==='deposit-pending'){
   const r=await native('scan',false,{scenario},signal);if(r.confirmedUnspentNotes===1)await set('Shielded deposit confirmed. Ready to prepare the loan.','ready');
  }else if(state.phase==='settlement-pending'||state.phase==='settled'){
   try{await new CommonCeilingSettlementVerifier(rpc).verify(await read('public',`${scenario}-loan-binding.json`));await set('Confirmed zero debt. Ready for shielded return.','settled');}catch{await set('Waiting for confirmed canonical zero-debt settlement.','settlement-pending');}
  }else if(state.phase==='return-pending'){
   if(await confirmReturn(signal))await set('Shielded return and spent collateral verified.','returned');else await set('Waiting for ten shielded return confirmations.','return-pending');
  }else if(state.phase==='complete'){
   await new CommonCeilingSettlementVerifier(rpc).verify(await read('public',`${scenario}-loan-binding.json`));if(!state.refundTxid&&!await confirmReturn(signal))throw new Error('Return lost confirmation depth');if(!lenderMode)await evm('withdraw',signal,false,true);await set('Shielded return and lender principal plus interest verified.','complete');
  }
  state.verifiedAt=Date.now();await save();
 }
 return {snapshot:()=>({...state}),walletMode,
  async bindWallet(address:string,signature:string,role:WalletRole='borrower'){
   if(!walletMode||!allow)throw new Error('Wallet borrowing is not enabled');
   if(!['fund-wallet','funding-pending','deposit','deposit-pending','ready'].includes(state.phase))throw new Error('Too late to change the borrower');
   const checked=await verifyWalletBinding(session,address,signature,role);
   // The contract also refuses a lender funding their own loan; this fails before any cost.
   if((role==='lender'?boundWallet:boundLender)?.toLowerCase()===checked.toLowerCase())throw new Error('Use different wallets for the borrower and the lender');
   if(role==='lender'){
    if(!lenderMode)throw new Error('Lender wallets are not enabled');
    if(boundLender){if(boundLender.toLowerCase()!==checked.toLowerCase())throw new Error('A different wallet is already bound');return;}
    const file=await open(lenderFile,'wx',0o600);try{await file.writeFile(JSON.stringify({version:1,session,address:checked,signature}));await file.sync();}finally{await file.close();}
    boundLender=checked;state.wallet={...state.wallet!,lender:checked};await save();return;
   }
   if(boundWallet){if(boundWallet.toLowerCase()!==checked.toLowerCase())throw new Error('A different wallet is already bound');return;}
   const file=await open(bindingFile,'wx',0o600);try{await file.writeFile(JSON.stringify({version:1,session,address:checked,signature}));await file.sync();}finally{await file.close();}
   boundWallet=checked;state.wallet={...state.wallet!,address:checked,action:null,loan:null};await save();
  },
  async attest(signal:AbortSignal){
   const action=state.wallet?.action;if(!allow||state.phase!=='wallet-action'||action?.stage!=='register'||action.pendingHash)throw new Error('No loan approval is waiting');
   await evm('attest',signal);const attested=await read('public',`${scenario}-wallet-eligibility.json`);
   state.wallet={...state.wallet!,action:{...action,attested}};await set('Collateral checked. Approve the loan in your wallet now.','wallet-action');
  },
  async reportWalletTx(stage:WalletStage,hash:Hex){
   const action=state.wallet?.action;if(!allow||state.phase!=='wallet-action'||!action||action.stage!==stage||action.pendingHash&&action.pendingHash!==hash)throw new Error('Wrong wallet step');
   action.pendingHash=hash;await set('Confirming your transaction on Sepolia.');await settleWalletTx(hash);
  },
  run:async(action:FreshAction,signal:AbortSignal)=>{
  if(action!=='refresh'&&!allow)throw new Error('Journey is read-only');
  if(action==='retry-verification'){if(state.phase!=='verification-pending'||!state.verification)throw new Error('No waiting verification');action=state.verification.resume;delete state.verification;state.phase=action==='borrow'?'ready':'settled';}
  if(action==='resume-approved'){if(state.phase!=='awaiting-approval'||!state.approval)throw new Error('No paused local approval');const purpose=state.approval.purpose;action=purpose==='deposit'?'deposit':purpose==='default'?'borrow':purpose==='refund'?'recover-paid':'return';delete state.approval;state.phase=purpose==='refund'?'recovery-sent':purpose==='deposit'?'deposit':purpose==='default'?'ready':'settled';}
  if(action!=='refresh'&&!allow)throw new Error('Journey is read-only');
  if(action==='refresh'){await refresh(signal);return;}
  const expected:Partial<Record<FreshAction,FreshPhase>>={'fund-wallet':'fund-wallet',deposit:'deposit',borrow:'ready','resume-borrow':'blocked',repay:'borrowed',settle:'repaid',return:'settled','confirm-return':'return-pending',withdraw:'returned','reconcile-preparation':'blocked'};
  // Verification that never finished before the market expired: nothing was signed, so retire it.
  if(action==='reconcile-preparation'&&state.phase==='verification-pending'&&state.verification?.resume==='borrow'){delete state.verification;state.phase='blocked';}
  // A lender who never funded can't hold the borrower here: nothing is supplied or signed yet.
  if(action==='reconcile-preparation'&&state.phase==='wallet-action'&&['lender-permission','lender-supply'].includes(state.wallet?.action?.stage??'')&&!state.wallet?.action?.pendingHash){state.wallet={...state.wallet!,action:null};state.phase='blocked';}
  if(action==='recover-paid'){
   if(!['settled','return-pending','recovery-sent'].includes(state.phase))throw new Error('This loan has no backup return');
   const phase=state.phase;
   try{await runRecovery(signal);state.verifiedAt=Date.now();await save();}catch(e){
    if(e instanceof LocalApprovalRequired){state.approval={purpose:'refund',id:e.id};await set('Review and approve your refund in your local terminal.','awaiting-approval');return;}
    await noteStop(action,e);await set('The backup step did not complete. Your loan is preserved; try again shortly.',phase);throw e;
   }
   return;
  }
  if(action==='claim-escrow'){
   if(state.phase!=='defaulted')throw new Error('No default to claim');
   try{await runClaim(signal);state.verifiedAt=Date.now();await save();}catch(e){await noteStop(action,e);await set('The lender claim did not complete. Your loan is preserved; try again shortly.','defaulted');throw e;}
   return;
  }
  if(action==='run-default'){
   if(!walletMode||!['borrowed','wallet-action','default-waiting'].includes(state.phase)||state.phase==='wallet-action'&&!['repay-permission','repay'].includes(state.wallet?.action?.stage??''))throw new Error('This loan cannot default now');
   const market=await read('public',`${scenario}-market.json`);
   if(Date.now()/1000<market.settlementCutoff){await set(`You can still repay. Default opens after ${new Date(market.settlementCutoff*1000).toISOString().slice(0,16).replace('T',' ')} UTC.`);return;}
   const phase=state.phase;try{await runDefault(signal);state.verifiedAt=Date.now();await save();}catch(e){await noteStop(action,e);await set('The default step did not complete. Your loan is preserved; try again shortly.',phase);throw e;}
   return;
  }
  if(state.phase!==expected[action])throw new Error('Wrong private loan stage');
  if(walletMode&&!boundWallet&&(action==='borrow'||action==='resume-borrow'))throw new Error('Bind your wallet first');
  if(lenderMode&&!boundLender&&(action==='borrow'||action==='resume-borrow'))throw new Error('Bind your lender wallet first');
  // Only borrowing resumes from blocked. A later step stays where it is, so the same step can be retried.
  const started=state.phase;
  try{
   if(action==='reconcile-preparation'){
    // A market that never got a report has moved no funds and made no loan.
    const saved=await exists('public',`${scenario}-sepolia.json`)?await read('public',`${scenario}-sepolia.json`):null;
    if(lenderMode&&saved?.registered!==true&&(saved||await exists('public',`${scenario}-market.json`))){
     if(saved?.supplyVerified===true){await walletAction('lender-withdraw','Switch to your lender wallet to withdraw this unused offer.');return;}
     await retirePreparation('The unused market was retired. Your collateral stays unpledged; you can try again.');return;
    }
    if(enrolled)throw new Error('Enrolled preparation requires explicit journal reconciliation');
    await assertUnsignedPreparation(source,home);
    const report=await read('public','default-sepolia.json');if(report.registered||report.borrowVerified||Object.keys(report.transactions).some(k=>!['fundLenderGas','mintLenderTestTokens','lenderPermission','supply','withdrawUnusedOffer','revokeUnusedPermission'].includes(k)))throw new Error('Not an unmatched preparation');
    await evm('withdraw-unused',signal);const reconciled=await read('public','default-sepolia.json');if(reconciled.unmatchedOfferWithdrawn!==true&&reconciled.unsuppliedPreparationReconciled!==true)throw new Error('Unused funds not reconciled');
    await native('scan',false,{scenario},signal);
    await archiveUnsignedPreparation(source,home,join(dir,`unsigned-${Date.now()}`));
    state.pool=null;state.maturity=null;state.expiry=null;await set('Unused lender setup reconciled and archived. Collateral remains unpledged.','ready');
   }else if(action==='fund-wallet'&&enrolled){if(await enrolled.fundingReady(signal))await set('Your ordinary test funding is confirmed.','deposit');else await set('Waiting for a testnet payment with ten confirmations.','funding-pending');
   }else if(action==='fund-wallet'){
    for(const [kind,from] of fundingSources){
     await set('Preparing only a verified ordinary test-wallet return.');
     if(!await exists('client',`fresh-${kind}-packet.json`))await native('fresh-transfer-prepare',false,{source:from,scenario:kind},signal);
     await native('fresh-send',true,{scenario:kind},signal);
    }
    await set('Waiting for the test wallet funding to confirm.','funding-pending');
   }else if(action==='deposit'){
    await options.intakeGate?.();
    await set('Preparing the shielded collateral deposit.');
    if(!await exists('client','fresh-deposit-packet.json'))await native('fresh-deposit-prepare',false,{},signal);
    const r=await native('fresh-send',true,{scenario:'deposit'},signal);state.depositTxid=String(r.txid);await set('Waiting for ten shielded deposit confirmations.','deposit-pending');
   }else if(action==='borrow'||action==='resume-borrow'){
    // A mined draw can outlive its admission window while a decryption service
    // is unavailable. Reconcile its exact receipt without requesting a new draw.
    if(!walletMode&&action==='resume-borrow'&&await exists('public',`${scenario}-sepolia.json`)){
     const report=await read('public',`${scenario}-sepolia.json`);
     if(report.registered===true&&report.transactions?.borrow){
      await evm('borrow',signal,false,true);
      if((await read('public',`${scenario}-sepolia.json`)).borrowVerified!==true)throw new Error('Existing draw not verified');
      await set('Existing confidential borrowing and encrypted debt reconciled.','borrowed');state.verifiedAt=Date.now();await save();return;
     }
    }
    if(enrolled){const h=await enrolled.health();if(h.cosigner!=='online'||h.lender!=='online')throw new VerificationUnavailable();}else for(const [role,port] of [['cosigner',43121],['lender',43122]] as const){const token=JSON.parse(await readFile(join(home,role,'http-token'),'utf8'));const r=await fetch(`http://127.0.0.1:${port}/health`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(2000)});const v=await r.json();if(v.role!==role||v.mode!=='testnet-loan')throw new Error('Signing role unavailable');}
    // The lock needs a fresh root. Any retry before that keeps the confirmed one instead of chasing a newer one.
    const supplied=await exists('public',`${scenario}-sepolia.json`)&&(await read('public',`${scenario}-sepolia.json`)).supplyVerified===true;
    if(!await exists('client',`${scenario}-default-draft.json`)&&(!walletMode||supplied||!state.anchorEvidence)){await native('scan',false,{scenario},signal);if(walletMode)await confirmAnchor(signal);}
    if(!await exists('public',`${scenario}-market.json`)){if(walletMode&&enrolled)await checkSigners(signal);await evm('deploy',signal,true);}
    state.pool=(await read('public',`${scenario}-market.json`)).pool;await save();
    if(!await exists('public',`${scenario}-sepolia.json`)||(await read('public',`${scenario}-sepolia.json`)).supplyVerified!==true){
     if(lenderMode){
      if(!await exists('public',`${scenario}-sepolia.json`)||!(await read('public',`${scenario}-sepolia.json`)).transactions?.mintLenderTestTokens)await evm('prepare-offer',signal);
      await walletAction('lender-permission','Switch to your lender wallet to fund this loan.');return;
     }
     await evm('supply',signal);
    }
    await set('Preparing the real collateral lock.');if(!await exists('client',`${scenario}-default-draft.json`))await native(['unpaid-separate-service-test','paid-backup-separate-service-test'].includes(config.testPurpose)?'prepare-unpaid-service-lock':'prepare-lock',false,{scenario},signal);
    if(walletMode&&(await read('client',`${scenario}-default-draft.json`)).anchor!==state.anchorEvidence?.root)throw new Error('Lock does not use the confirmed root');
    // A resume after this point must not sign the default or repeat the early test.
    if(state.maturity===null||!await exists('public',`${scenario}-frozen-default.json`)){
     await set('Separate roles are verifying and signing the timed default.');await roleSign('default',signal);
     const frozen=await native('service-freeze',false,{scenario,source:name},signal);state.maturity=Number(frozen.maturityHeight);state.expiry=Number(frozen.releaseExpiryHeight);await save();
    }
    if(!await exists('public',`${scenario}-early-rejection.json`)){
     // Each attempt keeps its own saved intent, so an interrupted one moves on to the next.
     const tried=await exists('client',`${scenario}-early-rejection-attempt.json`),again=await exists('client',`${scenario}-early-rejection-reconcile-attempt.json`);
     await native(!tried?'unpaid-early':again?'unpaid-early-diagnose':'unpaid-early-reconcile',true,{scenario},signal);
    }
    if(walletMode){const report=await read('public',`${scenario}-sepolia.json`);if(report.registered===true&&report.borrowVerified===true){await set('Confidential borrowing confirmed from your wallet.','borrowed');}else{if(report.registered===true)state.wallet={address:boundWallet,action:null,loan:{pool:report.pool,loanId:report.loanId}};await walletAction(report.registered===true?'borrow':'register',report.registered===true?'Borrow with your wallet.':'Collateral locked. Approve the loan with your wallet.');}state.verifiedAt=Date.now();await save();return;}
    if((await read('public',`${scenario}-sepolia.json`)).registered!==true)await evm('register',signal);
    if((await read('public',`${scenario}-sepolia.json`)).borrowVerified!==true)await evm('borrow',signal);
    await set('Confidential borrowing and encrypted debt verified.','borrowed');
   }else if(action==='repay'&&walletMode){
    await evm('mint-interest',signal);await walletAction('repay-permission','Allow the pool to take your repayment.');return;
   }else if(action==='settle'&&walletMode){
    await walletAction('request-settlement','Request loan closure with your wallet.');return;
   }else if(action==='repay'){
    await evm('repay',signal);await set('Full principal and interest repayment verified.','repaid');
   }else if(action==='settle'){
    await evm('settle',signal);await set('Waiting for confirmed zero-debt settlement.','settlement-pending');
   }else if(action==='return'){
    await new CommonCeilingSettlementVerifier(rpc).verify(await read('public',`${scenario}-loan-binding.json`));
    await set('The client and co-signer are independently verifying repayment.');const r=await roleSign('return',signal);state.returnTxid=r.txid;await save();
    await native('service-import-return',false,{scenario,source:name},signal);
    // Signing can take time: recheck canonical repayment immediately before broadcast.
    await new CommonCeilingSettlementVerifier(rpc).verify(await read('public',`${scenario}-loan-binding.json`));
    await native('service-send-return',true,{scenario,source:name},signal);await set('Waiting for the shielded return to confirm.','return-pending');
   }else if(action==='confirm-return'){
    if(await confirmReturn(signal))await set('Shielded return and spent collateral verified.','returned');else await set('Waiting for ten shielded return confirmations.','return-pending');
   }else if(action==='withdraw'){
    await new CommonCeilingSettlementVerifier(rpc).verify(await read('public',`${scenario}-loan-binding.json`));if(!state.refundTxid&&!await confirmReturn(signal))throw new Error('Return lost confirmation depth');if(lenderMode){await walletAction('lender-withdraw','Switch to your lender wallet to withdraw principal plus interest.');return;}await evm('withdraw',signal);const evidence=await read('public',`${scenario}-sepolia.json`);if(evidence.interestDeliveryVerified!==true)throw new Error('Lender interest delivery missing');await set('Shielded return and lender principal plus interest verified.','complete');
   }
   state.verifiedAt=Date.now();await save();
  }catch(error){if((error instanceof VerificationUnavailable||rpcOutage(error)||signal.aborted)&&(action==='borrow'||action==='resume-borrow'||action==='return')){state.verification={resume:action==='return'?'return':'borrow'};await set('Zcash verification is temporarily unavailable. Your saved loan is preserved; retry later.','verification-pending');return;}if(error instanceof LocalApprovalRequired){state.approval={purpose:error.purpose,id:error.id};await set('Review this transaction in your companion terminal, then resume.','awaiting-approval');return;}if(action==='confirm-return'){await set('Return not yet confirmed. Refresh before retrying.','return-pending');throw new Error('Waiting for return verification');}await noteStop(action,error);await set(`Stopped: ${state.step.replace(/^(Stopped: )+/,'')}`.slice(0,160),action==='deposit'?'deposit':action==='borrow'||action==='resume-borrow'?'blocked':started);throw new Error('Private loan operation stopped');}
 }};
}
