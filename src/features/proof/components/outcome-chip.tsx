import type {Outcome} from '@sicara/model/public-evidence';

const styles:Record<Outcome,[string,string]>={repaid:['Repaid','bg-emerald-300/12 text-emerald-200'],unpaid:['Unpaid','bg-rose-300/12 text-rose-200'],backup:['Backup return','bg-sky-300/12 text-sky-200']};

export function OutcomeChip({outcome}:{outcome:Outcome}){
 const [label,tone]=styles[outcome];
 return <span className={`inline-flex min-h-6 items-center rounded-full px-2.5 text-[11.5px] font-semibold ${tone}`}>{label}</span>;
}
