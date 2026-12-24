// Runs operations for every caller (WebSocket clients, the CLI and the MCP server).
// A command id runs once: the result is kept as a receipt and sent again for a resend.
import { operations, type Actor, type OperationName, type OperationSpec, type ResultMessage, type UndoEntry } from '../generated/protocol.ts';
import { validate } from '../protocol/validate.ts';
import type { Caller } from '../auth/tailscale.ts';
import { asksUser, newId, OpError } from '../util.ts';
import type { App } from '../app.ts';
import { handlers, type HandlerContext } from './handlers.ts';

export const actorOf = (caller: Caller): Actor => (caller.kind === 'agent' ? 'agent' : 'user');

export class Dispatcher {
  private readonly app: App;
  private readonly inflight = new Map<string, Promise<ResultMessage>>();

  constructor(app: App) {
    this.app = app;
  }

  /** `gone` is the end of the caller's connection. */
  async dispatch(caller: Caller, commandId: string, op: string, input: unknown, gone?: AbortSignal): Promise<ResultMessage> {
    // Before the receipt: secrets.run writes one that says it was interrupted while it still runs.
    const running = this.inflight.get(commandId);
    if (running) {
      this.app.secrets.callerWaits(commandId, gone);
      return running.then((r) => ({ ...r, duplicate: true }));
    }
    const stored = this.app.store.getReceipt(commandId);
    if (stored) return { ...stored, duplicate: true };
    const p = this.execute(caller, commandId, op, input, false, gone);
    this.inflight.set(commandId, p);
    try {
      return await p;
    } finally {
      this.inflight.delete(commandId);
    }
  }

  /** Runs an operation. `internal` skips the agent guard rails (used by undo.run after its own check). */
  async execute(caller: Caller, commandId: string, op: string, input: unknown, internal: boolean, gone?: AbortSignal): Promise<ResultMessage> {
    const spec = (operations as Record<string, OperationSpec>)[op];
    let result: ResultMessage;
    let audited = false;
    try {
      if (!spec) throw new OpError('unknown_operation', `No operation ${op}`);
      const errors = validate(spec.inputType, input);
      if (errors.length) throw new OpError('invalid_input', errors.join('; '));
      if (caller.kind === 'agent' && !internal) {
        const outcome = await this.guard(caller.sessionId, spec, input as Record<string, unknown>);
        this.app.store.audit(this.app.clock.now(), caller.sessionId, op, input, outcome);
        audited = true;
      }
      const ctx: HandlerContext = { app: this.app, caller, commandId, actor: actorOf(caller), ...(gone ? { gone } : {}) };
      const handler = handlers[spec.name] as (input: unknown, ctx: HandlerContext) => Promise<{ output: unknown; undo?: { input: unknown; description: string } }>;
      const r = await handler(input, ctx);
      const outErrors = validate(spec.outputType, r.output);
      if (outErrors.length) throw new OpError('internal', `Output of ${op} does not match the schema: ${outErrors.join('; ')}`);
      result = { type: 'result', commandId, op, ok: true, output: r.output };
      if (spec.kind === 'reversible' && r.undo && spec.undo) {
        const undoSpec = operations[spec.undo];
        const undoErrors = validate(undoSpec.inputType, r.undo.input);
        if (undoErrors.length) throw new OpError('internal', `Undo input for ${op} is invalid: ${undoErrors.join('; ')}`);
        const entry: UndoEntry = { undoId: newId('u-'), op, description: r.undo.description, createdAt: this.app.clock.now(), undone: false, actor: actorOf(caller) };
        this.app.store.insertUndo(entry, spec.undo, r.undo.input);
        result.undo = entry;
        this.app.changed('undo');
      }
    } catch (e) {
      const err = e instanceof OpError ? { code: e.code, message: e.message } : { code: 'internal', message: (e as Error).message };
      result = { type: 'result', commandId, op, ok: false, error: err };
      if (caller.kind === 'agent' && !internal && !audited) this.app.store.audit(this.app.clock.now(), caller.sessionId, op, input, err.code === 'rejected' ? 'rejected' : err.code === 'denied' ? 'denied' : 'failed');
    }
    if (spec && spec.kind !== 'read') this.app.store.putReceipt(result, this.app.clock.now());
    return result;
  }

  /**
   * Guard rails for operations an agent runs. Reads, creates and reversible changes run; permanent ones
   * and setting changes ask the user in a client first; some operations are never allowed.
   */
  private async guard(sessionId: string, spec: OperationSpec, input: Record<string, unknown>): Promise<string> {
    const session = this.app.store.getSession(sessionId);
    if (!session) throw new OpError('denied', 'The calling session no longer exists');
    if (spec.name === 'sessions.settle' && input.sessionId !== sessionId) {
      throw new OpError('denied', 'Agents may settle only their own session');
    }
    if (spec.agent === 'deny') throw new OpError('denied', `Agents may not run ${spec.name}`);
    if (spec.name === 'settings.set') {
      const def = this.app.settings.definition(String(input.key), String(input.scope));
      if (def.changeableBy === 'user') throw new OpError('denied', `${def.key} is a guard rail; only the user can change it`);
    }
    if (spec.setting && !this.app.settingsToolsAllowed(session)) {
      throw new OpError('denied', 'Settings tools are off for Codex and ACP sessions');
    }
    const permanent = spec.kind === 'permanent';
    if (!asksUser(spec)) return 'ran';
    const answer = await this.app.runtime.requestApproval(sessionId, {
      kind: spec.setting ? 'setting' : 'operation',
      title: permanent ? (spec.confirm ?? 'Are you sure?') : `The agent wants to run ${spec.name}`,
      detail: `${spec.description}\n\n${JSON.stringify(input, null, 2)}`,
      options: permanent
        ? [{ id: 'confirm', label: 'Yes, do it', kind: 'allow' }, { id: 'cancel', label: 'Cancel', kind: 'deny' }]
        : [{ id: 'allow', label: 'Allow', kind: 'allow' }, { id: 'deny', label: 'Deny', kind: 'deny' }],
    }).catch(() => ({ optionId: 'cancel' }));
    if (answer.optionId === 'deny' || answer.optionId === 'cancel') throw new OpError('rejected', 'The user said no');
    return 'approved';
  }
}

export type { OperationName };
