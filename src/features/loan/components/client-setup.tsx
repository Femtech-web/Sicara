import Link from 'next/link';
import {focusRing} from '@/components/ui/control-styles';
import {Key,LoaderCircle,ShieldCheck,Users} from '@/components/ui/icons';
import {CopyText} from './copy-text';
import {card} from './styles';

const roles=[
 {icon:Key,name:'You, the borrower',text:'Deposit shielded ZEC, borrow confidential cUSDC, repay, and get your ZEC back.'},
 {icon:ShieldCheck,name:'A co-signer',text:'Checks both chains on their own machine and signs only what the chains show.'},
 {icon:Users,name:'Your lender',text:'Funds the loan and earns 2%, or takes the collateral if it isn’t repaid.'},
];

/** Shown until the borrower's own client answers. The website alone can't hold a loan's keys. */
export function ClientSetup({local,connecting,unsupported}:{local:boolean|null;connecting:boolean;unsupported:boolean}){
 const steps=[
  {title:'Set up Sicara',command:'make setup'},
  {title:'Create your loan’s keys with your co-signer and lender',command:'pnpm private:join my-loan client <invite>'},
  {title:'Start your client',command:'pnpm private:run start my-loan'},
 ];
 return <section aria-labelledby="setup-title" className={`${card} p-5 sm:p-8`}>
  <h2 id="setup-title" className="text-[22px] font-bold tracking-[-0.03em] text-white sm:text-[26px]">{unsupported?'Your client is in a test mode':local?'Start Sicara on this computer':'Sicara runs on your own computer'}</h2>
  <p className="mt-3 max-w-[60ch] text-[15px] leading-6 text-[#b2bbd0]">{unsupported?'It’s running a setup this screen doesn’t show. Start it with `pnpm private:run start` for a loan.':'Your ZEC sits in a key shared by three people, so no one of them can move it alone. Each person’s part of that key stays on their own machine. This page talks to the Sicara client on yours.'}</p>
  {!unsupported&&<ul className="mt-6 grid gap-3 sm:grid-cols-3">{roles.map(({icon:Icon,name,text})=><li key={name} className="flex gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.025] p-4 sm:block"><Icon size={18} className="mt-0.5 shrink-0 text-[#9aa8ff]"/><div><p className="text-[14px] font-semibold text-white sm:mt-3">{name}</p><p className="mt-1 text-[13px] leading-5 text-[#a7b0c6]">{text}</p></div></li>)}</ul>}
  <ol className="mt-7 space-y-5">{steps.map((s,i)=><li key={s.title} className="flex gap-3.5">
   <span aria-hidden="true" className="flex size-[27px] shrink-0 items-center justify-center rounded-full border border-white/[0.12] text-[11px] font-bold text-[#a7b0c6]">{i+1}</span>
   <div className="min-w-0 flex-1 space-y-2"><p className="pt-1 text-[14px] font-semibold text-[#e3e7f3]">{s.title}</p><CopyText text={s.command} label={`step ${i+1} command`}/></div>
  </li>)}
   <li className="flex gap-3.5"><span aria-hidden="true" className="flex size-[27px] shrink-0 items-center justify-center rounded-full border border-white/[0.12] text-[11px] font-bold text-[#a7b0c6]">4</span><p className="pt-1 text-[14px] font-semibold text-[#e3e7f3]">{local?'This page connects by itself':'Open http://127.0.0.1:3000 on that computer'}</p></li>
  </ol>
  <div className="mt-7 flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] pt-5">
   {local?<p role="status" aria-live="polite" className="flex items-center gap-2 text-[13px] text-[#a7b0c6]">{connecting?<><LoaderCircle size={15} className="animate-spin motion-reduce:animate-none"/>Looking for your client…</>:<><span className="size-1.5 rounded-full bg-[#5d6680]"/>Not running yet. Checking every few seconds.</>}</p>:<p className="text-[13px] text-[#a7b0c6]">Testnet only. Your co-signer and lender follow the same guide.</p>}
   <Link href="/docs" className={`text-[13px] font-semibold text-[#c4cbff] underline-offset-4 hover:underline ${focusRing}`}>How it works</Link>
  </div>
 </section>;
}
