/** Confidential token amounts are integers in the token's smallest unit. */
export function tokenUnits(input:string,decimals:number):bigint{
 if(![6,8].includes(decimals)||!new RegExp(`^\\d{1,12}(?:\\.\\d{0,${decimals}})?$`).test(input))throw new Error(`Enter an amount with up to ${decimals} decimal places.`);
 const [whole,fraction='']=input.split('.');const amount=BigInt(whole)*10n**BigInt(decimals)+BigInt(fraction.padEnd(decimals,'0'));
 if(amount<=0n||amount>=(1n<<64n))throw new Error('Enter a positive amount within the token limit.');return amount;
}
export function formatTokenAmount(units:bigint,decimals=8){
 const scale=10n**BigInt(decimals),whole=units/scale,fraction=(units%scale).toString().padStart(decimals,'0').replace(/0+$/,'');
 return fraction?`${whole}.${fraction}`:whole.toString();
}
export const zec=(zats:number)=>(zats/1e8).toLocaleString(undefined,{maximumFractionDigits:8});
