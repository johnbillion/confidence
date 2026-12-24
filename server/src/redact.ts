// Takes secret values out of a command's output, as typed and in the encodings programs commonly print.
const MASK = '[redacted]';
/** Shorter pieces of base64 would match ordinary output. */
const MIN_BASE64_PIECE = 4;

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

function forms(value: string): string[] {
  const base64 = [value, `${value}\n`].map((v) => Buffer.from(v).toString('base64')).concat(base64Pieces(value));
  const uri = encodeURIComponent(value);
  const strict = uri.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const urls = [uri, strict].flatMap((u) => [u, u.replace(/%20/g, '+')]);
  return [
    value,
    JSON.stringify(value).slice(1, -1),
    ...base64,
    ...base64.map((b) => b.replace(/\+/g, '-').replace(/\//g, '_')),
    ...urls,
    ...urls.map((u) => u.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase())),
  ];
}

export class Redactor {
  private readonly pattern: RegExp;
  /** The longest text a match can have. A cut in the output can leave part of a secret this close to it. */
  readonly longest: number;

  constructor(values: string[]) {
    // Longest first, so a value that contains another is taken out whole.
    const all = [...new Set(values.flatMap(forms))].filter(Boolean).sort((a, b) => b.length - a.length);
    this.longest = all[0]?.length ?? 0;
    this.pattern = all.length ? new RegExp(all.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : /(?!)/g;
  }

  redact(text: string): string {
    return text.replace(this.pattern, MASK);
  }
}
