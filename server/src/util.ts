import { randomUUID } from 'node:crypto';
import type { OperationSpec } from './generated/protocol.ts';

export const newId = (prefix = '') => prefix + randomUUID();

/** When an agent runs this operation, the server waits for the user to answer before running it. */
export const asksUser = (spec: OperationSpec): boolean => spec.kind === 'permanent' || spec.agent === 'ask' || Boolean(spec.setting);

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

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A title from the first prompt: the first line, cut at a word boundary. The limit is generous
 * because clients truncate titles with CSS to the width they have.
 */
export function titleFromPrompt(prompt: string, max = 200): string {
  const line = prompt.trim().split('\n').find((l) => l.trim()) ?? 'New session';
  const clean = line.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '') + '…';
}
