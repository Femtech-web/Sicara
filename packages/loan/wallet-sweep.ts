/** A participant moves their own ordinary funds out. The key goes to the native process
 * over stdin only and stays out of its output, so nothing here can log it. */
import {sensitiveNative} from '../shared/sensitive-native';
import {privateDirectory} from '../custody/companion-vault';
export type WalletKey={spendingKey:string}|{lenderSeed:string;lenderContext:string};
export type Sweep={binary:string;dir:string;birthday:number;key:WalletKey};
// Each call rescans from the wallet's birthday, so an older wallet needs longer than other native calls.
const scanTimeout=960_000;
export const sweepBalance=async(s:Sweep)=>{await privateDirectory(s.dir);const r=await sensitiveNative(s.binary,['--wallet-sweep',s.dir],{action:'balance',birthday:s.birthday,...s.key},scanTimeout);return {address:String(r.address),spendableZats:BigInt(String(r.spendableZats))};};
export function sweepRequest(to:string,amountZats:number){
 if(!/^utest1[023456789acdefghjklmnpqrstuvwxyz]{50,500}$/.test(to))throw new Error('A testnet unified address is required');
 if(!Number.isSafeInteger(amountZats)||amountZats<=0)throw new Error('Invalid amount');
 return {to,amountZats};
}
export async function sweepSend(s:Sweep,to:string,amountZats:number,also:{to:string;amountZats:number}[]=[]){
 await privateDirectory(s.dir);
 const r=await sensitiveNative(s.binary,['--wallet-sweep',s.dir,'--send-isolated-test'],{action:'send',birthday:s.birthday,...s.key,...sweepRequest(to,amountZats),...(also.length?{also:also.map(p=>sweepRequest(p.to,p.amountZats))}:{})},scanTimeout);
 if(r.state!=='wallet-sweep-sent'||typeof r.txid!=='string')throw new Error('Transfer stopped');
 return {txid:r.txid,feeZats:Number(r.feeZats)};
}
/** Sends everything the wallet's largest notes hold, with no change, to move funds to a newer wallet. Repeat until empty. */
export async function sweepMove(s:Sweep,to:string){
 await privateDirectory(s.dir);
 const r=await sensitiveNative(s.binary,['--wallet-sweep',s.dir,'--send-isolated-test'],{action:'send',birthday:s.birthday,...s.key,to:sweepRequest(to,1).to,moveAll:true},scanTimeout);
 if(r.state!=='wallet-sweep-sent'||typeof r.txid!=='string')throw new Error('Transfer stopped');
 return {txid:r.txid,amountZats:Number(r.amountZats),feeZats:Number(r.feeZats)};
}
export const sweepStatus=async(s:Sweep)=>{const r=await sensitiveNative(s.binary,['--wallet-sweep',s.dir],{action:'confirm',birthday:s.birthday,...s.key},scanTimeout);return {txid:String(r.txid),confirmations:Number(r.confirmations)};};
