/**
 * A model id as its line and version: `claude-opus-5-5` is `claude-opus` 5.5, `gpt-6.2-sol` is
 * `gpt-sol` 6.2. Undefined for an id with no version, such as `sonnet`.
 */
function parseModelId(id: string): { line: string; version: number[] } | undefined {
  const words: string[] = [];
  const version: number[] = [];
  for (const part of id.toLowerCase().split(/[-.]/)) {
    // A date snapshot such as `20251001` names a release of the same version.
    if (/^\d{8}$/.test(part)) continue;
    if (/^\d+$/.test(part)) version.push(Number(part));
    else words.push(part);
  }
  return version.length ? { line: words.join('-'), version } : undefined;
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** The newest model in `models` from the same line as `current` and newer than it, if any. */
export function newerModel(current: string, models: string[]): string | undefined {
  const from = parseModelId(current);
  if (!from) return undefined;
  let best: { id: string; version: number[] } | undefined;
  for (const id of models) {
    const m = parseModelId(id);
    if (!m || m.line !== from.line || compare(m.version, best?.version ?? from.version) <= 0) continue;
    best = { id, version: m.version };
  }
  return best?.id;
}
