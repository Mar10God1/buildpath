// Adapted from LifePath's document_facts (source page, excerpt, match status) @ f664ba8
/** The page and words a fact came from, checked against the document's own text: an excerpt that is not there says so. */
export type FactSource={source_page:number|null;source_excerpt:string|null;match_status:"exact"|"approximate"|"not_found"|null};
export type DocPage={num:number;text:string};
const loose=(s:string)=>s.normalize("NFKC").toLowerCase().replace(/[^a-z0-9$.]+/g," ").trim();
export function factSource(excerpt:unknown,pages:readonly DocPage[],paged:boolean):FactSource{
 const words=String(excerpt??"").trim().slice(0,1000);
 if(!words||!pages.length)return {source_page:null,source_excerpt:null,match_status:null};
 const page=(p:DocPage)=>paged?p.num:null;
 const exact=pages.find(p=>p.text.includes(words));
 if(exact)return {source_page:page(exact),source_excerpt:words,match_status:"exact"};
 const w=loose(words),near=w?pages.find(p=>loose(p.text).includes(w)):undefined;
 return {source_page:near?page(near):null,source_excerpt:words,match_status:near?"approximate":"not_found"};
}
/** The words around a value found by pattern. */
export function excerptAround(value:string,pages:readonly DocPage[]):string{
 for(const p of pages){const i=p.text.indexOf(value);if(i>=0)return p.text.slice(Math.max(0,i-60),i+value.length+60).trim();}
 return "";
}
