// A small Markdown renderer for chat messages: headings, emphasis, code, links, lists, quotes,
// tables and rules. It builds Preact elements, never HTML strings, so message text can't inject markup.
import type { ComponentChildren, JSX } from 'preact';
import { useState } from 'preact/hooks';
import { copyText, Dialog } from './common.tsx';
import { LocalMedia, localMediaPath } from './media.tsx';

function CodeBlock({ text }: { text: string }) {
  const [result, setResult] = useState('');
  return <div class="md-code-block">
    <button type="button" class="text-button md-code-copy" aria-label="Copy code" onClick={async () => setResult(await copyText(text) ? 'Copied' : 'Could not copy')}>Copy</button>
    <span class="sr-only" role="status">{result}</span>
    <pre class="md-code"><code>{text}</code></pre>
  </div>;
}


// URLs don't contain these unencoded, so a URL inside JSON or a code span ends before them.
const bareUrl = /\b(?:https?:\/\/|www\.)[^\s<>"{}`\\]+/gi;

/** Splits `text` into plain runs and bare URLs, trimming trailing punctuation and unmatched `)` as GFM does. */
export function autolinks(text: string): [string, string | null][] {
  const parts: [string, string | null][] = [];
  let at = 0;
  for (const m of text.matchAll(bareUrl)) {
    let url = m[0];
    for (;;) {
      const last = url.at(-1);
      if (last === undefined) break;
      if ('?!.,:*_~\'";'.includes(last)) url = url.slice(0, -1);
      else if (last === ')' && count(url, ')') > count(url, '(')) url = url.slice(0, -1);
      else break;
    }
    if (!url || url.toLowerCase() === 'www.' || url.endsWith('://')) continue;
    if (m.index > at) parts.push([text.slice(at, m.index), null]);
    parts.push([url, url.toLowerCase().startsWith('www.') ? `https://${url}` : url]);
    at = m.index + url.length;
  }
  if (at < text.length) parts.push([text.slice(at), null]);
  return parts;
}

const count = (s: string, c: string) => s.split(c).length - 1;

/** Plain text with its bare URLs as links. */
export function linked(text: string): ComponentChildren[] {
  return autolinks(text).map(([t, url]) => (url ? <A href={url}>{t}</A> : t));
}

/** Only web and mail links are followed. */
function safeHref(url: string): string | null {
  const u = url.trim();
  return /^(https?:|mailto:)/i.test(u) ? u : null;
}

function A({ href, children }: { href: string; children: ComponentChildren }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function MarkdownTable({ header, rows }: { header: string[]; rows: string[][] }) {
  const [expanded, setExpanded] = useState(false);
  const table = <table>
    <thead><tr>{header.map(h => <th>{inline(h)}</th>)}</tr></thead>
    <tbody>{rows.map(row => <tr>{header.map((_, c) => <td>{inline(row[c] ?? '')}</td>)}</tr>)}</tbody>
  </table>;
  return <div class="md-table-block">
    <button type="button" class="text-button" aria-label="Maximise table" onClick={() => setExpanded(true)}>Maximise table</button>
    <div class="md-table">{table}</div>
    {expanded && <Dialog title="Table" testid="expanded-table" onDismiss={() => setExpanded(false)}
      actions={<button type="button" class="text-button" onClick={() => setExpanded(false)}>Close</button>}>
      <div class="md-table md-table-expanded">{table}</div>
    </Dialog>}
  </div>;
}

// ------------------------------------------------------------------ inline

function inline(text: string, inLink = false): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let buf = '';
  const flush = () => {
    if (!buf) return;
    if (inLink) out.push(buf);
    else out.push(...linked(buf));
    buf = '';
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const rest = text.slice(i);
    if (c === '\\' && i + 1 < text.length && /[!-/:-@[-`{-~]/.test(text[i + 1]!)) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (c === '\n') {
      // Agents write single line breaks meaning a new line, so keep them.
      flush();
      out.push(<br />);
      i++;
      continue;
    }
    if (c === '`') {
      const run = /^`+/.exec(rest)![0];
      const end = text.indexOf(run, i + run.length);
      if (end !== -1) {
        flush();
        const code = text.slice(i + run.length, end).replace(/^ (.+) $/, '$1');
        out.push(<code>{inLink ? code : linked(code)}</code>);
        i = end + run.length;
        continue;
      }
      buf += run;
      i += run.length;
      continue;
    }
    if (c === '!' && text[i + 1] === '[') {
      const link = parseLink(text, i + 1);
      if (link) {
        flush();
        const href = safeHref(link.url);
        const local = href ? null : localMediaPath(link.url);
        out.push(href ? <A href={href}>{link.label || href}</A> : local ? <LocalMedia path={local} label={link.label} /> : link.label);
        i = link.end;
        continue;
      }
    }
    if (c === '[' && !inLink) {
      const link = parseLink(text, i);
      if (link) {
        flush();
        const href = safeHref(link.url);
        const local = href ? null : localMediaPath(link.url);
        out.push(href ? <A href={href}>{inline(link.label, true)}</A> : local ? <LocalMedia path={local} label={inline(link.label)} /> : inline(link.label));
        i = link.end;
        continue;
      }
    }
    if (c === '<') {
      const m = /^<((?:https?|mailto):[^\s<>]+)>/i.exec(rest);
      if (m) {
        flush();
        out.push(<A href={m[1]!}>{m[1]}</A>);
        i += m[0].length;
        continue;
      }
    }
    const delim = /^(\*\*|__|~~|\*|_)/.exec(rest)?.[1];
    if (delim) {
      const end = findClose(text, i + delim.length, delim);
      const wordy = delim[0] === '_' && ((i > 0 && /\w/.test(text[i - 1]!)) || (end !== -1 && /\w/.test(text[end + delim.length] ?? '')));
      if (end !== -1 && end > i + delim.length && !/\s/.test(text[i + delim.length]!) && !wordy) {
        flush();
        const inner = inline(text.slice(i + delim.length, end), inLink);
        out.push(delim === '~~' ? <del>{inner}</del> : delim.length === 2 ? <strong>{inner}</strong> : <em>{inner}</em>);
        i = end + delim.length;
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

function findClose(text: string, from: number, delim: string): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      const run = /^`+/.exec(text.slice(i))![0];
      const end = text.indexOf(run, i + run.length);
      i = end === -1 ? i + run.length : end + run.length;
      continue;
    }
    if (text.startsWith(delim, i) && !/\s/.test(text[i - 1]!)) {
      // `*` must not be the start of `**`.
      if (delim.length === 1 && text[i + 1] === delim) {
        const close2 = findClose(text, i + 2, delim + delim);
        i = close2 === -1 ? i + 2 : close2 + 2;
        continue;
      }
      return i;
    }
    i++;
  }
  return -1;
}

function parseLink(text: string, at: number): { label: string; url: string; end: number } | null {
  let depth = 0;
  let i = at;
  for (; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === '[') depth++;
    else if (text[i] === ']' && --depth === 0) break;
  }
  if (i >= text.length || text[i + 1] !== '(') return null;
  const m = /^\(\s*<?([^\s<>)]*(?:\([^\s)]*\)[^\s<>)]*)*)>?(?:\s+"[^"]*")?\s*\)/.exec(text.slice(i + 1));
  if (!m) return null;
  return { label: text.slice(at + 1, i), url: m[1]!, end: i + 1 + m[0].length };
}

// ------------------------------------------------------------------ blocks

const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const heading = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const rule = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const quote = /^ {0,3}> ?(.*)$/;
const bullet = /^( {0,3})([-*+])(\s+|$)(.*)$/;
const ordered = /^( {0,3})(\d{1,9})([.)])(\s+|$)(.*)$/;
const tableSep = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

const startsBlock = (line: string) => fence.test(line) || heading.test(line) || rule.test(line) || quote.test(line) || bullet.test(line) || ordered.test(line);

function blocks(lines: string[]): JSX.Element[] {
  const out: JSX.Element[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = fence.exec(line))) {
      const marker = m[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[i]!)) body.push(lines[i++]!);
      i++;
      out.push(<CodeBlock text={body.join('\n')} />);
      continue;
    }
    if ((m = heading.exec(line))) {
      const level = Math.min(m[1]!.length, 3);
      const Tag = (['h3', 'h4', 'h5'] as const)[level - 1]!;
      out.push(<Tag class={`md-h${level}`}>{inline(m[2] ?? '')}</Tag>);
      i++;
      continue;
    }
    if (rule.test(line)) {
      out.push(<hr />);
      i++;
      continue;
    }
    if (quote.test(line)) {
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim() && (m = quote.exec(lines[i]!) ?? (body.length ? /^(.*)$/.exec(lines[i]!) : null))) {
        if (!quote.test(lines[i]!) && startsBlock(lines[i]!)) break;
        body.push(m[1]!);
        i++;
      }
      out.push(<blockquote>{blocks(body)}</blockquote>);
      continue;
    }
    if (bullet.test(line) || ordered.test(line)) {
      const r = list(lines, i);
      out.push(r.el);
      i = r.end;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && tableSep.test(lines[i + 1]!) && lines[i + 1]!.includes('-')) {
      const header = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) rows.push(splitRow(lines[i++]!));
      out.push(<MarkdownTable header={header} rows={rows} />);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !(para.length && startsBlock(lines[i]!))) para.push(lines[i++]!.trim());
    out.push(<p>{inline(para.join('\n'))}</p>);
  }
  return out;
}

function list(lines: string[], start: number): { el: JSX.Element; end: number } {
  const first = lines[start]!;
  const isOrdered = ordered.test(first);
  const markerOf = (l: string) => {
    const m = isOrdered ? ordered.exec(l) : bullet.exec(l);
    if (!m) return null;
    return isOrdered
      ? { indent: m[1]!.length, width: m[1]!.length + m[2]!.length + 1 + Math.max(1, m[4]!.length), text: m[5]!, n: Number(m[2]), delim: m[3]! }
      : { indent: m[1]!.length, width: m[1]!.length + 1 + Math.max(1, m[3]!.length), text: m[4]!, n: 0, delim: '' };
  };
  const firstMarker = markerOf(first)!;
  const items: string[][] = [];
  let loose = false;
  let i = start;
  let blankBefore = false;
  while (i < lines.length) {
    const l = lines[i]!;
    const mk = markerOf(l);
    if (mk && mk.indent < firstMarker.width) {
      if (blankBefore && items.length) loose = true;
      items.push([mk.text]);
      blankBefore = false;
      i++;
      continue;
    }
    if (!l.trim()) {
      blankBefore = true;
      i++;
      continue;
    }
    const indent = l.length - l.trimStart().length;
    if (indent >= 2 && items.length) {
      if (blankBefore) items.at(-1)!.push('');
      items.at(-1)!.push(l.slice(Math.min(indent, firstMarker.width)));
      blankBefore = false;
      i++;
      continue;
    }
    if (!blankBefore && items.length && !startsBlock(l)) {
      // A lazy continuation line of the last item's paragraph.
      items.at(-1)!.push(l.trim());
      i++;
      continue;
    }
    break;
  }
  const end = i;
  const children = items.map((body) => {
    const content = blocks(body);
    // A tight list shows its paragraphs without spacing.
    return <li>{loose ? content : content.map((c) => (c.type === 'p' ? <span class="md-tight">{c.props.children}</span> : c))}</li>;
  });
  const el = isOrdered ? (
    <ol start={firstMarker.n} class={loose ? 'md-loose' : undefined}>
      {children}
    </ol>
  ) : (
    <ul class={loose ? 'md-loose' : undefined}>{children}</ul>
  );
  return { el, end };
}

/** Renders `text` as Markdown. */
export function Markdown({ text, testid }: { text: string; testid?: string }) {
  return (
    <div class="markdown" data-testid={testid}>
      {blocks(text.replace(/\r\n?/g, '\n').split('\n'))}
    </div>
  );
}
