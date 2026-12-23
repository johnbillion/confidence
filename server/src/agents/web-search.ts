import type { SearchResult } from '../generated/protocol.ts';

const MAX_RESULTS = 50;

/** Where the JSON array that opens at `start` ends, ignoring brackets inside strings, or -1. */
function arrayEnd(source: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return i + 1;
  }
  return -1;
}

/** The links in Claude's WebSearch output, which has them as JSON after "Links:", and the text around them. */
export function parseSearchResults(output: string): { results: SearchResult[]; summary: string } | null {
  const source = output.slice(0, 20_000);
  const marker = /Links:\s*(\[)/.exec(source);
  if (!marker) return null;
  const start = marker.index + marker[0].length - 1;
  const end = arrayEnd(source, start);
  if (end < 0) return null;
  let rows: any[];
  try {
    rows = JSON.parse(source.slice(start, end));
  } catch {
    return null;
  }
  const results = new Map<string, SearchResult>();
  for (const row of rows) {
    if (results.size >= MAX_RESULTS) break;
    if (typeof row?.url !== 'string' || typeof row.title !== 'string' || !URL.canParse(row.url)) continue;
    const url = new URL(row.url);
    if (!['https:', 'http:'].includes(url.protocol) || results.has(url.href)) continue;
    results.set(url.href, { title: row.title.trim().slice(0, 300) || url.hostname, url: url.href });
  }
  const summary = [source.slice(0, marker.index).trim(), source.slice(end).trim()].filter(Boolean).join('\n\n');
  return { results: [...results.values()], summary };
}
