/** Verifies the connected wallets' own Sepolia transactions from the chain. The browser
 * only reports a hash; sender, target, call and arguments are decided here. No keys.
 */
import {createPublicClient,decodeFunctionData,getAddress,http,verifyMessage,type Hex,type PublicClient,type Transport} from 'viem';
import {sepolia} from 'viem/chains';
import {walletBindingMessage,walletPoolAbi,walletTokenAbi,type WalletEligibility,type WalletRole,type WalletStage} from '../model/wallet-loan';
export class WalletTxFailed extends Error {constructor(message:string){super(message);this.name='WalletTxFailed';}}
export async function verifyWalletBinding(session:string,address:string,signature:string,role:WalletRole='borrower'){
 if(!/^0x[a-fA-F0-9]{40}$/.test(address)||!/^0x[a-fA-F0-9]{130}$/.test(signature))throw new Error('Invalid wallet binding');
 if(!await verifyMessage({address:address as Hex,message:walletBindingMessage(session,address,role),signature:signature as Hex}))throw new Error('Wallet signature does not match');
 return getAddress(address);
}
export type WalletExpectation={stage:WalletStage;borrower:Hex;sender?:Hex;pool:Hex;token:Hex;loanId:Hex;offerId:Hex;eligibility?:WalletEligibility};
function checkCall(e:WalletExpectation,input:Hex){
 if(e.stage==='repay-permission'||e.stage==='lender-permission'){const c=decodeFunctionData({abi:walletTokenAbi,data:input});return c.functionName==='setOperator'&&c.args[0].toLowerCase()===e.pool.toLowerCase();}
 const c=decodeFunctionData({abi:walletPoolAbi,data:input});
 if(e.stage==='register'){
  if(c.functionName!=='registerAndMatch'||!e.eligibility||c.args[2]!==e.offerId)return false;
  const a=c.args[0],x=e.eligibility;
  return a.loanId===x.loanId&&a.borrower.toLowerCase()===e.borrower.toLowerCase()&&a.claim===x.claim&&a.custodyKey===x.custodyKey&&a.root===x.root&&a.snapshotBlock===x.snapshotBlock&&a.snapshotHeight===BigInt(x.snapshotHeight)&&a.proofHash===x.proofHash&&a.validUntil===BigInt(x.validUntil);
 }
 if(e.stage==='settle')return c.functionName==='finalizeSettlement'&&c.args[0]===e.loanId&&c.args[1]===true;
 if(e.stage==='lender-supply')return c.functionName==='supply'&&c.args[0]===e.offerId;
 if(e.stage==='lender-withdraw')return c.functionName==='withdrawAll'&&c.args[0]===e.offerId;
 const name=({borrow:'borrow',repay:'repay','request-settlement':'requestSettlement'} as const)[e.stage];
 return c.functionName===name&&c.args[0]===e.loanId;
}
/** A revert or a mismatched call is final; a timeout leaves the same hash pending. */
export async function verifyWalletTx(client:PublicClient,hash:Hex,e:WalletExpectation,confirmations=3){
 if(!/^0x[a-f0-9]{64}$/i.test(hash))throw new WalletTxFailed('Invalid transaction');
 const receipt=await client.waitForTransactionReceipt({hash,confirmations,timeout:240_000});
 const tx=await client.getTransaction({hash});
 const target=e.stage==='repay-permission'||e.stage==='lender-permission'?e.token:e.pool;
 if(receipt.status!=='success')throw new WalletTxFailed('Your transaction reverted');
 if(tx.from.toLowerCase()!==(e.sender??e.borrower).toLowerCase()||tx.to?.toLowerCase()!==target.toLowerCase())throw new WalletTxFailed('Transaction is from another wallet or to another contract');
 let matches=false;try{matches=checkCall(e,tx.input);}catch{/* Undecodable input is a mismatch. */}
 if(!matches)throw new WalletTxFailed('Transaction is not the requested loan step');
 if((await client.getBlock({blockNumber:receipt.blockNumber})).hash!==receipt.blockHash)throw new Error('Transaction reorganized');
 return {hash,block:Number(receipt.blockNumber),blockHash:receipt.blockHash};
}
export const walletChainClient=(rpc:string,transport?:Transport)=>createPublicClient({chain:sepolia,transport:transport??http(rpc,{timeout:15_000,retryCount:1})}) as PublicClient;
