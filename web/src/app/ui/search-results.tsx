import type {SearchResult} from '../../core/protocol.ts';
import {Markdown} from './markdown.tsx';
export function SearchResults({results,summary,mode}:{results:SearchResult[];summary:string;mode?:string}) {
 const safe=results.flatMap(result=>{try{const url=new URL(result.url);return ['https:','http:'].includes(url.protocol)?[{...result,url:url.href,site:url.hostname}]:[];}catch{return [];}});
 return <section class="search-results" data-testid="search-results">
  <small class="muted">Mode: {mode??'Web'}</small>
  {safe.length ? <ul>{safe.map(result=><li key={result.url}><a href={result.url} target="_blank" rel="noopener noreferrer">{result.title}</a><small class="muted">{result.site}</small></li>)}</ul> : <p>No search results.</p>}
  {summary && <Markdown text={summary} />}
 </section>;
}
