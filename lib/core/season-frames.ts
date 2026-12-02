// Ported from LifePath lib/season-frames.ts @ f664ba8 (unchanged)
export type Season="spring"|"summer"|"fall"|"winter";
export const seasons:Season[]=["spring","summer","fall","winter"];
export function seasonFrame(season:Season,year:number){
 if(!seasons.includes(season)||!Number.isInteger(year)||year<1800||year>2200)throw Error("Choose a season and year.");
 const iso=(y:number,m:number,d:number)=>new Date(Date.UTC(y,m,d)).toISOString().slice(0,10);
 const start={spring:2,summer:5,fall:8,winter:11}[season],end=season==="winter"?iso(year+1,2,0):iso(year,start+3,0);
 return {from:iso(year,start,1),to:end,label:season[0].toUpperCase()+season.slice(1)+" "+(season==="winter"?year+"–"+(year+1):year)};
}
/** Include both winter boundaries so every month of the selected year is visible. */
export function seasonCells(year:number){return [seasonFrame("winter",year-1),...seasons.map(s=>seasonFrame(s,year))];}
