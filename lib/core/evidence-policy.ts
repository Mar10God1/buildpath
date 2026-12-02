// Ported from LifePath lib/evidence-policy.ts @ f664ba8 (unchanged)
/** Trust weights are decision heuristics, not calibrated probabilities. */
export const evidenceWeights:Record<string,number>={user_correction:100,official_record:99,official_document:99,transcript:98,document:96,employment_record:98,school_record:98,birth_certificate:99,marriage_certificate:99,government_id:99,property_record:98,vehicle_record:98,tax:98,resume:93,photo_metadata:90,video_metadata:90,confirmed:80,user:70,memory:70,remembered:70,unknown:55,inferred:35,uncertain:25};
export function evidenceScore(source:string,quality=100){return Math.round((evidenceWeights[source]??evidenceWeights.unknown)*Math.max(0,Math.min(100,quality))/100);}
/** The 1–10 confidence score a weighted 0–100 evidence score earns. The same table as scoreFromPercent() in
 * lib/confidence-scale.ts (copied here because this file is loaded without imports; tests/confidence-scale.test.cjs
 * checks they match). */
export function evidenceConfidence(weighted:number){
 return weighted>=100?9:weighted>=97?7:weighted>=91?6:weighted>=85?5:weighted>=70?4:weighted>=50?3:weighted>=30?2:1;
}
/** Rule 1 of the confidence scale (docs/confidence-scale/): incoming evidence replaces a value only when its score is
 * higher; an overridden (person's own) value or a 9 is never replaced automatically. */
export function evidenceWinner(current:{source:string;quality:number;overridden?:boolean}|null,incoming:{source:string;quality:number},linked=true){
 if(!linked||incoming.quality<80||current?.overridden)return 'keep' as const;
 const now=current?evidenceConfidence(evidenceScore(current.source,current.quality)):0;
 if(now>=9)return 'keep' as const;
 return evidenceConfidence(evidenceScore(incoming.source,incoming.quality))>now?'replace' as const:'keep' as const;
}
