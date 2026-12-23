import type { SearchResult } from '../../core/protocol.ts';
import { Markdown } from './markdown.tsx';

/** The result with its site's name, or nothing for a link that isn't to the web. */
function webResult(result: SearchResult): (SearchResult & { site: string })[] {
  try {
    const url = new URL(result.url);
    return ['https:', 'http:'].includes(url.protocol) ? [{ ...result, url: url.href, site: url.hostname }] : [];
  } catch {
    return [];
  }
}

export function SearchResults({ results, summary, mode }: { results: SearchResult[]; summary: string; mode?: string }) {
  const safe = results.flatMap(webResult);
  return (
    <section class="search-results" data-testid="search-results">
      <small class="muted">Mode: {mode ?? 'Web'}</small>
      {safe.length ? (
        <ul>
          {safe.map((r) => (
            <li key={r.url}>
              <a href={r.url} target="_blank" rel="noopener noreferrer">
                {r.title}
              </a>
              <small class="muted">{r.site}</small>
            </li>
          ))}
        </ul>
      ) : (
        <p>No search results.</p>
      )}
      {summary && <Markdown text={summary} />}
    </section>
  );
}
