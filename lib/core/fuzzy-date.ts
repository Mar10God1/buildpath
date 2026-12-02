// Ported from LifePath lib/fuzzy-date.ts @ f664ba8 (unchanged, apart from holding the SeasonDateFrame type itself)
import {seasonFrame,type Season} from "./season-frames";
/** From LifePath lib/record-timeframes.ts. */
export type SeasonDateFrame={season:Season;year:number};
/** A date the user remembers either exactly (a full date) or approximately (a year, optionally a month). */
export type FuzzyDate = { mode: "exact" | "approx" | "season"; date: string; year: string; month: string; season?: Season };
export const emptyFuzzyDate = (mode: FuzzyDate["mode"] = "approx"): FuzzyDate => ({ mode, date: "", year: "", month: "" });

const thisYear = new Date().getFullYear();

/** Convert to the fields the timeline API stores. Returns an error message when the input is incomplete or invalid. */
export function fuzzyToFields(value: FuzzyDate): { date: string; year: string; precision: "day" | "month" | "year"; approximate: boolean; empty: boolean; error?: string; frame?: SeasonDateFrame } {
  if (value.mode === "exact") {
    if (!value.date) return { date: "", year: "", precision: "day", approximate: false, empty: true };
    const year = Number(value.date.slice(0, 4));
    if (year < 1900 || year > thisYear + 1) return { date: "", year: "", precision: "day", approximate: false, empty: false, error: `Use a date between 1900 and ${thisYear + 1}.` };
    return { date: value.date, year: value.date.slice(0, 4), precision: "day", approximate: false, empty: false };
  }
  const year = value.year.trim();
  if (!year && value.mode === "season")return {date:"",year:"",precision:"year",approximate:true,empty:false,error:"Add the season year."};
  if (!year) return { date: "", year: "", precision: "year", approximate: true, empty: true };
  if (!/^\d{4}$/.test(year) || Number(year) < 1900 || Number(year) > thisYear + 1) return { date: "", year: "", precision: "year", approximate: true, empty: false, error: `Use a 4-digit year between 1900 and ${thisYear + 1}.` };
  if(value.mode === "season") {
    if(!value.season) return {date:"",year,precision:"year",approximate:true,empty:false,error:"Choose a season."};
    return {date:"",year,precision:"year",approximate:true,empty:false,frame:{season:value.season,year:Number(year)}};
  }
  if (value.month) return { date: `${year}-${value.month}-01`, year, precision: "month", approximate: true, empty: false };
  return { date: "", year, precision: "year", approximate: true, empty: false };
}

/** Comparable value for checking that an end comes after a start. */
export const fuzzySortKey = (value: FuzzyDate) => { const f = fuzzyToFields(value); return f.empty || f.error ? "" : f.frame ? seasonFrame(f.frame.season,f.frame.year).from : f.date || f.year; };


export function fuzzyFromFields(date:string|null|undefined,year:number|null|undefined,precision?:string|null,frame?:SeasonDateFrame|null):FuzzyDate {
 if(frame) return {mode:"season",date:"",year:String(frame.year),month:"",season:frame.season};
 if(date && precision!=="month" && precision!=="year")return {mode:"exact",date,year:date.slice(0,4),month:""};
 return {mode:"approx",date:"",year:date?.slice(0,4)|| (year?String(year):""),month:date&&precision==="month"?date.slice(5,7):""};
}
