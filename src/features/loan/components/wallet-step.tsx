"use client";
import {useState} from 'react';
import {useBalance,useConnection,usePublicClient,useReadContract,useSignMessage,useSwitchChain,useWalletClient,useWriteContract} from 'wagmi';
import {BaseError,UserRejectedRequestError,type Hex} from 'viem';
import {decryptValues,encryptAmount,settlementProof} from '@/features/privacy/lib/fhe-client';
import {focusRing,primaryButton} from '@/components/ui/control-styles';
import {ExternalLink,LoaderCircle,Wallet,WarningCircle} from '@/components/ui/icons';
import {useWalletDialog} from '@/features/wallet/hooks/use-wallet-dialog';
import {lenderStages,walletBindingMessage,walletPoolAbi,walletTokenAbi,type WalletRole,type WalletStage,type WalletState} from '@sicara/model/wallet-loan';
import {formatTokenAmount,tokenUnits} from '../model/amount';

const labels:Record<WalletStage,string>={'lender-permission':'Allow the market to take the loan','lender-supply':'Fund the loan',register:'Approve the loan',borrow:'Borrow','repay-permission':'Allow repayment',repay:'Repay everything','request-settlement':'Request zero-debt proof',settle:'Confirm zero debt','lender-withdraw':'Withdraw'};
const savedKey=(session:string,stage:WalletStage)=>`sicara:wallet-tx:${session}:${stage}`;
const short=(a?:string|null)=>a?`${a.slice(0,6)}…${a.slice(-4)}`:'';
const secondary=`min-h-10 w-full rounded-full border border-white/10 px-4 text-[13px] font-semibold text-[#cfd6ea] transition-colors hover:bg-white/5 disabled:opacity-50 ${focusRing}`;
export type WalletHandlers={onBind:(address:string,signature:string,role:WalletRole)=>Promise<void>;onAttest:()=>Promise<void>;onReport:(stage:WalletStage,hash:Hex)=>Promise<void>};

/** The wallets sign every borrower and lender action; the local client then checks each hash on chain. */
export function WalletStep({session,wallet,busy:clientBusy,onBind,onAttest,onReport}:{session:string;wallet:WalletState;busy:boolean}&WalletHandlers){
 const {address,chainId}=useConnection(),openWallet=useWalletDialog(),client=usePublicClient({chainId:11155111}),walletClient=useWalletClient(),write=useWriteContract(),sign=useSignMessage(),chain=useSwitchChain();
 const balance=useBalance({address,chainId:11155111,query:{enabled:!!address,refetchInterval:30_000}});
 const [busy,setBusy]=useState(''),[error,setError]=useState(''),[debt,setDebt]=useState<bigint>(),[amount,setAmount]=useState(''),[position,setPosition]=useState<bigint>();
 const action=wallet.action,lenderStep=!!action&&lenderStages.includes(action.stage),needsBorrower=!wallet.address,needsLender=!!wallet.address&&wallet.lender===null;
 const role=lenderStep||needsLender?'Lender':'Borrower',expected=lenderStep?wallet.lender:wallet.address;
 const isBound=!!address&&expected?.toLowerCase()===address.toLowerCase(),isLender=!!address&&wallet.lender?.toLowerCase()===address.toLowerCase();
 const offerId=action?.offerId??wallet.loan?.offerId,poolAddress=action?.pool??wallet.loan?.pool;
 const maximum=useReadContract({address:action?.pool,abi:walletPoolAbi,functionName:'maximumPrincipal',chainId:11155111,query:{enabled:action?.stage==='borrow'}});
 // Each step costs a small fraction of this on Sepolia; below it, a step could fail for gas.
 const lowGas=isBound&&balance.data!==undefined&&balance.data.value<1_000_000_000_000_000n;
 async function guarded(work:()=>Promise<void>){if(busy)return;setError('');try{await work();}catch(e){setError(e instanceof BaseError&&e.walk(c=>c instanceof UserRejectedRequestError) instanceof UserRejectedRequestError?'You declined this in your wallet. Nothing was sent.':e instanceof Error&&e.message.length<160?e.message:'This step didn’t complete. Check progress before trying again.');}finally{setBusy('');}}
 const bind=(as:WalletRole)=>guarded(async()=>{if(!address)return;setBusy('Check your wallet…');const signature=await sign.signMessageAsync({message:walletBindingMessage(session,address,as)});await onBind(address,signature,as);});
 const viewPosition=()=>guarded(async()=>{if(!poolAddress||!offerId||!client||!walletClient.data)return;setBusy('Approve private viewing…');const state=await client.readContract({address:poolAddress,abi:walletPoolAbi,functionName:'positionState',args:[offerId]});const [available]=await decryptValues(walletClient.data,poolAddress,[state[2]]);setPosition(available);});
 const viewDebt=()=>guarded(async()=>{if(!wallet.loan||!client||!walletClient.data)return;setBusy('Approve private viewing…');const state=await client.readContract({address:wallet.loan.pool,abi:walletPoolAbi,functionName:'loanState',args:[wallet.loan.loanId]});const [value]=await decryptValues(walletClient.data,wallet.loan.pool,[state[2]]);setDebt(value);});
 const step=()=>guarded(async()=>{
  if(!action||!address||!client||!isBound)return;const owner=address,{stage,pool,token,loanId,offerId}=action,key=savedKey(session,stage);
  if(chainId!==11155111){setBusy('Switch to Sepolia…');await chain.switchChainAsync({chainId:11155111});}
  const earlier=localStorage.getItem(key) as Hex|null;
  if(earlier){await onReport(stage,earlier);localStorage.removeItem(key);return;}
  let hash:Hex;
  if(stage==='register'){
   if(!action.attested||action.attested.eligibility.validUntil<Date.now()/1000+15){setBusy('Checking your collateral lock…');await onAttest();return;}
   const {eligibility:a,signature}=action.attested;setBusy('Check your wallet…');
   hash=await write.writeContractAsync({account:owner,address:pool,abi:walletPoolAbi,functionName:'registerAndMatch',args:[{...a,snapshotHeight:BigInt(a.snapshotHeight),validUntil:BigInt(a.validUntil)},signature,offerId],chainId:11155111});
  }else if(stage==='borrow'||stage==='repay'){
   let units:bigint;
   if(stage==='borrow'){
    // An over-limit request would silently draw nothing, because the check is encrypted.
    if(maximum.data===undefined)throw new Error('Loading your borrowing limit. Try again in a moment.');
    units=tokenUnits(amount,6);if(units<=0n||units>maximum.data)throw new Error(`Enter an amount up to ${formatTokenAmount(maximum.data,6)} cUSDC.`);
   }else{
    if(!walletClient.data)throw new Error('Reconnect your wallet.');
    setBusy('Approve private viewing…');const state=await client.readContract({address:pool,abi:walletPoolAbi,functionName:'loanState',args:[loanId]});[units]=await decryptValues(walletClient.data,pool,[state[2]]);setDebt(units);
    if(units<=0n)throw new Error('You have nothing left to repay.');
   }
   setBusy('Encrypting in your browser…');const encrypted=await encryptAmount(pool,owner,units);setBusy('Check your wallet…');
   hash=await write.writeContractAsync({account:owner,address:pool,abi:walletPoolAbi,functionName:stage,args:[loanId,encrypted.handle,encrypted.proof],chainId:11155111});
  }else if(stage==='lender-supply'){
   setBusy('Encrypting in your browser…');const ceiling=await client.readContract({address:pool,abi:walletPoolAbi,functionName:'commonCeiling'}),encrypted=await encryptAmount(pool,owner,ceiling);setBusy('Check your wallet…');
   hash=await write.writeContractAsync({account:owner,address:pool,abi:walletPoolAbi,functionName:'supply',args:[offerId,encrypted.handle,encrypted.proof],chainId:11155111});
  }else if(stage==='lender-withdraw'){
   setBusy('Check your wallet…');hash=await write.writeContractAsync({account:owner,address:pool,abi:walletPoolAbi,functionName:'withdrawAll',args:[offerId],chainId:11155111});
  }else if(stage==='repay-permission'||stage==='lender-permission'){
   const now=Number((await client.getBlock()).timestamp);setBusy('Check your wallet…');
   hash=await write.writeContractAsync({account:owner,address:token,abi:walletTokenAbi,functionName:'setOperator',args:[pool,now+1800],chainId:11155111});
  }else if(stage==='request-settlement'){
   setBusy('Check your wallet…');hash=await write.writeContractAsync({account:owner,address:pool,abi:walletPoolAbi,functionName:'requestSettlement',args:[loanId],chainId:11155111});
  }else{
   setBusy('Getting the zero-debt proof…');const state=await client.readContract({address:pool,abi:walletPoolAbi,functionName:'loanState',args:[loanId]});const proof=await settlementProof(state[5]).catch(()=>{throw new Error('The zero-debt proof isn’t ready yet. Wait a minute, then try again.');});setBusy('Check your wallet…');
   hash=await write.writeContractAsync({account:owner,address:pool,abi:walletPoolAbi,functionName:'finalizeSettlement',args:[loanId,true,proof],chainId:11155111});
  }
  // Saved first: a lost local reply resubmits this same hash, never a second transaction.
  localStorage.setItem(key,hash);await onReport(stage,hash);localStorage.removeItem(key);
 });
 const disabled=!!busy||clientBusy;
 return <div className="space-y-3 rounded-2xl border border-white/[0.09] bg-white/[0.025] p-4">
  <div className="flex items-center justify-between gap-3">
   <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#d9defa]"><Wallet size={15} className="text-[#9aa8ff]"/>{role} wallet</span>
   {address&&<span className="font-mono text-[11.5px] text-[#8f9ab4]" title={address}>{short(address)}</span>}
  </div>
  {!address?<><p className="text-[13px] leading-5 text-[#a7b0c6]">{wallet.lender===undefined?'Your Sepolia wallet borrows and repays.':'One Sepolia wallet borrows and repays. A different one funds the loan as the lender.'} Each needs a little Sepolia ETH for gas.</p><button type="button" onClick={openWallet} className={`${primaryButton} min-h-12 text-[15px]`}>Connect wallet</button></>
  :needsBorrower?<><p className="text-[13px] leading-5 text-[#a7b0c6]">Use this wallet to borrow and repay. Signing this message moves no funds.</p><button type="button" disabled={disabled} onClick={()=>void bind('borrower')} className={`${primaryButton} min-h-12 text-[15px]`}>{busy||'Use this wallet to borrow'}</button></>
  :needsLender?<>{address.toLowerCase()===wallet.address!.toLowerCase()?<p className="text-[13px] leading-5 text-[#a7b0c6]">Now switch to a different wallet in your wallet app. That one acts as the lender.</p>:<p className="text-[13px] leading-5 text-[#a7b0c6]">Use this wallet as the lender. It funds the loan and gets repaid with interest.</p>}<button type="button" disabled={disabled||address.toLowerCase()===wallet.address!.toLowerCase()} onClick={()=>void bind('lender')} className={`${primaryButton} min-h-12 text-[15px]`}>{busy||'Use this wallet to lend'}</button></>
  :!isBound&&action?<p role="alert" className="flex gap-2 text-[13px] leading-5 text-amber-200"><WarningCircle size={16} className="mt-0.5 shrink-0"/>Switch to the {role.toLowerCase()} wallet ({short(expected)}) in your wallet app for this step.</p>:null}
  {lowGas&&<p role="alert" className="text-[12.5px] leading-5 text-amber-200">This wallet is nearly out of Sepolia ETH. Top it up before the next step.</p>}
  {isBound&&action?.stage==='borrow'&&!action.pendingHash&&<div>
   <div className="flex items-baseline justify-between"><label htmlFor="wallet-loan-amount" className="text-[13px] text-[#a7b0c6]">Amount to borrow</label><button type="button" disabled={maximum.data===undefined} onClick={()=>maximum.data!==undefined&&setAmount(formatTokenAmount(maximum.data,6))} className={`text-[12px] font-semibold text-[#aab6ff] hover:text-white disabled:opacity-40 ${focusRing}`}>Max {maximum.data!==undefined?formatTokenAmount(maximum.data,6):'…'}</button></div>
   <div className="mt-2 flex items-center rounded-2xl border border-white/10 bg-black/25 pr-4 focus-within:border-[#8798ff]/60"><input id="wallet-loan-amount" inputMode="decimal" autoComplete="off" value={amount} onChange={e=>setAmount(e.target.value)} maxLength={22} placeholder="0.00" className="min-w-0 flex-1 bg-transparent px-4 py-3 text-[26px] font-semibold tracking-tight text-white outline-none placeholder:text-[#4d566e]"/><span className="text-[15px] font-semibold text-[#a7b0c6]">cUSDC</span></div>
   <p className="mt-2 text-[12px] text-[#8f9ab4]">One draw · 2% flat interest · the amount stays encrypted</p>
  </div>}
  {isBound&&action&&(action.pendingHash?<p role="status" className="flex items-center gap-2 text-[13px] leading-5 text-[#c9d2ea]"><LoaderCircle size={15} className="animate-spin motion-reduce:animate-none"/>Waiting for Sepolia to confirm. <a href={`https://sepolia.etherscan.io/tx/${action.pendingHash}`} target="_blank" rel="noreferrer" className={`inline-flex items-center gap-1 underline underline-offset-4 ${focusRing}`}>View<ExternalLink size={12}/></a></p>
   :<button type="button" disabled={disabled} onClick={()=>void step()} className={`${primaryButton} min-h-12 text-[15px]`}>{busy||(action.stage==='register'&&!action.attested?'Check collateral':labels[action.stage])}</button>)}
  {busy&&<p role="status" className="sr-only">{busy}</p>}
  {(isLender&&offerId||isBound&&!lenderStep&&wallet.loan)&&<div className="flex gap-2">
   {isLender&&offerId&&<button type="button" disabled={!!busy||!walletClient.data} onClick={()=>void viewPosition()} className={secondary}>{position===undefined?'Show lender balance':`Lender balance: ${formatTokenAmount(position,6)} cUSDC`}</button>}
   {isBound&&!lenderStep&&wallet.loan&&<button type="button" disabled={!!busy||!walletClient.data} onClick={()=>void viewDebt()} className={secondary}>{debt===undefined?'Show what I owe':`You owe ${formatTokenAmount(debt,6)} cUSDC`}</button>}
  </div>}
  {error&&<p role="alert" className="text-[12.5px] leading-5 text-amber-200">{error}</p>}
 </div>;
}
