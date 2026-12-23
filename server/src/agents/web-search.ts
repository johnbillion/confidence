import type {SearchResult} from '../generated/protocol.ts';
/** Extract Claude's Links JSON without treating nested/quoted brackets as delimiters. */
export function parseSearchResults(output: string): {results: SearchResult[]; summary: string} | null {
 const source=output.slice(0,20000);const marker=/Links:\s*(\[)/.exec(source);if(!marker)return null;
 const start=marker.index+marker[0].length-1;let depth=0,quoted=false,escaped=false,end=-1;
 for(let i=start;i<source.length;i++){const c=source[i];if(quoted){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;continue;}if(c==='"')quoted=true;else if(c==='[')depth++;else if(c===']'&&--depth===0){end=i+1;break;}}
 if(end<0)return null;
 try{const rows:unknown=JSON.parse(source.slice(start,end));if(!Array.isArray(rows))return null;
  const seen=new Set<string>();const results:SearchResult[]=[];
  for(const row of rows){if(!row||typeof row!=='object'||typeof row.url!=='string'||typeof row.title!=='string')continue;try{const url=new URL(row.url);if(!['https:','http:'].includes(url.protocol)||seen.has(url.href))continue;seen.add(url.href);results.push({title:row.title.trim().slice(0,300)||url.hostname,url:url.href});if(results.length>=50)break;}catch{}}
  return {results,summary:[source.slice(0,marker.index).trim(),source.slice(end).trim()].filter(Boolean).join('\n\n')};
 }catch{return null;}
}
