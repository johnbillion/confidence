import { randomUUID } from 'node:crypto';

export const newId = (prefix = '') => prefix + randomUUID();

export class OpError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export const notFound = (what: string, id: string) => new OpError('not_found', `No ${what} with id ${id}`);
export const invalid = (message: string) => new OpError('invalid_input', message);

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A title from the first prompt: the first line, cut at a word boundary. */
export function titleFromPrompt(prompt: string, max = 60): string {
  const line = prompt.trim().split('\n').find((l) => l.trim()) ?? 'New session';
  const clean = line.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '') + '…';
}
