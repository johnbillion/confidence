// Takes secret values out of a command's output, as typed and in the encodings programs commonly print.
const MASK = '[redacted]';
/** Shorter pieces of base64 would match ordinary output. */
const MIN_BASE64_PIECE = 4;
/** A shorter start of a value at the end of cut-off output would often be ordinary output. */
const MIN_PART = 3;

/**
 * The part of a value's base64 that stays the same wherever the value sits in a longer text, such as
 * the password in `user:password`. It depends on the value's offset within a group of 3 bytes.
 */
function base64Pieces(value: string): string[] {
  const bytes = Buffer.from(value);
  return [0, 1, 2].flatMap((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64').replace(/=+$/, '');
    const piece = encoded.slice(offset && offset + 1, Math.floor(((offset + bytes.length) * 8) / 6));
    return piece.length >= MIN_BASE64_PIECE ? [piece] : [];
  });
}

const hex = (code: number, digits: number) => code.toString(16).padStart(digits, '0');

function jsonForms(value: string): string[] {
  const plain = JSON.stringify(value).slice(1, -1);
  const ascii = plain.replace(/[^\0-\x7f]/g, (c) => `\\u${hex(c.charCodeAt(0), 4)}`);
  const upper = plain.replace(/[^\0-\x7f]/g, (c) => `\\u${hex(c.charCodeAt(0), 4).toUpperCase()}`);
  // Go escapes these three, and PHP escapes slashes.
  const html = [plain, ascii].map((j) => j.replace(/[<>&]/g, (c) => `\\u${hex(c.charCodeAt(0), 4)}`));
  return [plain, ascii, upper, ...html].flatMap((j) => [j, j.replace(/\//g, '\\/')]);
}

function urlForms(value: string): string[] {
  const uri = encodeURIComponent(value);
  const strict = uri.replace(/[!'()*]/g, (c) => `%${hex(c.charCodeAt(0), 2).toUpperCase()}`);
  const urls = [uri, strict].flatMap((u) => [u, u.replace(/%20/g, '+')]);
  return [...urls, ...urls.map((u) => u.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase()))];
}

/** As a shell's `set -x`, `printf %q` or Python's `repr` prints it. */
function quotedForms(value: string): string[] {
  const escaped = value.replace(/\\/g, '\\\\');
  const bytes = [...Buffer.from(escaped)].map((b) => (b < 0x80 ? String.fromCharCode(b) : `\\x${hex(b, 2)}`)).join('');
  return [
    value.replace(/'/g, `'\\''`),
    value.replace(/'/g, `'"'"'`),
    value.replace(/[^\w@%+=:,./\u0080-\uffff-]/g, '\\$&'),
    ...[escaped, bytes].flatMap((v) => [v, v.replace(/'/g, "\\'")]),
  ];
}

function htmlForms(value: string): string[] {
  const text = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return ['"', '&quot;', '&#34;'].flatMap((double) => ["'", '&#39;', '&#039;', '&#x27;', '&apos;'].map((single) => text.replace(/["']/g, (c) => (c === '"' ? double : single))));
}

/** The forms that programs break over several lines or into groups. */
function wrappedForms(value: string): string[] {
  const base64 = [value, `${value}\n`].map((v) => Buffer.from(v).toString('base64')).concat(base64Pieces(value));
  const digits = Buffer.from(value).toString('hex');
  return [...base64, ...base64.map((b) => b.replace(/\+/g, '-').replace(/\//g, '_')), digits, digits.toUpperCase()];
}

const unique = (forms: string[]) => [...new Set(forms)].filter(Boolean);

/** The text without its whitespace, and where each remaining character was. */
function squeeze(text: string): { text: string; at: Uint32Array } {
  const at = new Uint32Array(text.length);
  const parts: string[] = [];
  let n = 0;
  for (const m of text.matchAll(/\S+/g)) {
    parts.push(m[0]);
    for (let i = 0; i < m[0].length; i++) at[n++] = m.index + i;
  }
  return { text: parts.join(''), at };
}

function matches(text: string, forms: string[]): [number, number][] {
  const found: [number, number][] = [];
  for (const f of forms) for (let i = text.indexOf(f); i >= 0; i = text.indexOf(f, i + f.length)) found.push([i, i + f.length]);
  return found;
}

/** Where the start of a form begins at the very end of the text, or -1. */
function partAtEnd(text: string, forms: string[]): number {
  let longest = 0;
  for (const f of forms) {
    for (let n = Math.min(f.length - 1, text.length); n >= MIN_PART && n > longest; n--) if (text.endsWith(f.slice(0, n))) longest = n;
  }
  return longest ? text.length - longest : -1;
}

/** Best effort: a program can always print a value in a form that isn't here. */
export class Redactor {
  private readonly plain: string[];
  private readonly wrapped: string[];
  /** The longest text a match can have. A cut in the output can leave part of a secret this close to it. */
  readonly longest: number;

  constructor(values: string[]) {
    // Half of a surrogate pair can't be encoded, and is printed as the replacement character.
    const all = values.map((v) => v.toWellFormed());
    this.plain = unique(all.flatMap((v) => [v, ...jsonForms(v), ...urlForms(v), ...quotedForms(v), ...htmlForms(v)]));
    this.wrapped = unique(all.flatMap(wrappedForms));
    // Twice, for the whitespace in wrapped forms.
    this.longest = 2 * Math.max(0, ...[...this.plain, ...this.wrapped].map((f) => f.length));
  }

  /** With `unfinished`, the output was cut off, so it can end part of the way through a value. */
  redact(text: string, unfinished = false): string {
    const flat = squeeze(text);
    const spans = matches(text, this.plain);
    const wrapped = matches(flat.text, this.wrapped);
    if (unfinished) {
      const plain = partAtEnd(text, this.plain);
      if (plain >= 0) spans.push([plain, text.length]);
      const part = partAtEnd(flat.text, this.wrapped);
      if (part >= 0) wrapped.push([part, flat.text.length]);
    }
    for (const [start, end] of wrapped) spans.push([flat.at[start]!, flat.at[end - 1]! + 1]);
    spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

    const parts: string[] = [];
    let done = 0;
    for (const [start, end] of spans) {
      if (start >= done) parts.push(text.slice(done, start), MASK);
      done = Math.max(done, end);
    }
    return parts.join('') + text.slice(done);
  }
}
