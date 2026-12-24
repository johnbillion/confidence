import type { SecretField } from '../../core/protocol.ts';
import { useEffect, useId, useState } from 'preact/hooks';
import type { ChatItem } from '../../core/session-view.ts';
import type { ServerState } from '../hub.ts';
import { statusLabel } from './common.tsx';
import { useHub } from './context.ts';
import { linked } from './markdown.tsx';

type SecretItem = Extract<ChatItem, { kind: 'approval' }> & { secret: NonNullable<Extract<ChatItem, { kind: 'approval' }>['secret']> };

/** Asks for secrets a command needs. The values stay in this component until they are sent, and are never stored. */
export function SecretCard({ item, sessionId, server }: { item: SecretItem; sessionId: string; server: ServerState }) {
  const hub = useHub();
  const [values, setValues] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { reason, url, cwd, secrets } = item.secret;
  const declining = server.outbox.find((o) => o.op === 'approvals.answer' && o.input.requestId === item.requestId);
  const answered = item.resolvedWith !== undefined || declining !== undefined;
  const complete = secrets.every((s) => !!values[s.name]);
  const session = server.sessions.find((s) => s.id === sessionId);
  const running = item.resolvedWith === 'run' && !!session?.runningSecrets?.includes(item.requestId);

  // Another device can answer, or the server can close the request.
  useEffect(() => {
    if (answered) setValues({});
  }, [answered]);

  const send = async () => {
    if (sending || !complete || !server.connected) return;
    setSending(true);
    setError(null);
    try {
      await hub.read('secrets.answer', { sessionId, requestId: item.requestId, values }, server.key);
      setValues({});
    } catch (e) {
      const dropped = (e as { code?: string }).code === 'offline';
      setError(dropped ? 'The connection dropped, so the command may not have run. If this card is still open once you are connected, try again.' : (e as Error).message);
    } finally {
      setSending(false);
    }
  };
  const decline = () => {
    setValues({});
    const option = item.options.find((o) => o.kind === 'deny')?.id ?? 'decline';
    hub.perform('approvals.answer', { sessionId, requestId: item.requestId, optionId: option }, server.key);
  };

  let outcome = 'Declined';
  if (running) outcome = 'The command is running';
  else if (item.resolvedWith === 'run') outcome = 'Sent to the command';
  else if (item.closed) outcome = 'Closed without an answer';
  else if (item.resolvedWith === undefined && declining) outcome += ` (${statusLabel(declining.status).toLowerCase()})`;

  return (
    <div class="row row-agent" data-key={item.key}>
      <span class="sr-only">Agent:</span>
      <form
        class={`approval tone-${answered ? 'neutral' : 'waiting'}`}
        data-testid="secret-card"
        autocomplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {!answered && <span class="approval-label">Needs your answer</span>}
        <strong class="card-title">{item.title}</strong>
        <div class="secret-text">{linked(reason)}</div>
        {url && <div class="secret-text">{linked(url)}</div>}
        <pre class="mono small" data-testid="secret-command">
          {item.detail}
        </pre>
        <span class="meta">In {cwd}</span>
        {!answered && (
          <>
            {secrets.map((s) => (
              <SecretInput key={s.name} field={s} value={values[s.name] ?? ''} disabled={sending} onInput={(v) => setValues((all) => ({ ...all, [s.name]: v }))} />
            ))}
            <span class="meta">This command can do anything with what you enter, so only continue if you recognise it. Confidence doesn't save what you enter, and removes it from the output the agent sees where it can.</span>
            {!server.connected && <span class="meta">You need a connection to run this. Your answer can't wait to be sent later.</span>}
          </>
        )}
        {error && (
          <span class="error-text" role="alert" data-testid="secret-error">
            {error}
          </span>
        )}
        {answered ? (
          <>
            <div class="answered" data-testid="answered">
              {outcome}
            </div>
            {/* During a turn the composer has the Stop button. */}
            {running && session?.status !== 'running' && (
              <div class="button-row">
                <button type="button" class="card-button deny" data-testid="secret-stop" onClick={() => hub.perform('sessions.stop', { sessionId }, server.key)}>
                  Stop command
                </button>
              </div>
            )}
          </>
        ) : (
          <div class="button-row">
            <button type="submit" class="card-button" data-testid="secret-run" disabled={sending || !complete || !server.connected}>
              Run command
            </button>
            <button type="button" class="card-button deny" data-testid="secret-decline" disabled={sending} onClick={decline}>
              Decline
            </button>
          </div>
        )}
      </form>
    </div>
  );
}

function SecretInput({ field, value, disabled, onInput }: { field: SecretField; value: string; disabled: boolean; onInput: (v: string) => void }) {
  const id = useId();
  const [shown, setShown] = useState(false);
  return (
    <div class="secret-field">
      <label class="label" for={id}>
        {field.label}
        {field.deliver === 'env' ? (
          <span>
            {' '}
            (sent as <span class="mono">{field.name}</span>)
          </span>
        ) : (
          <span> (sent to standard input)</span>
        )}
      </label>
      <div class="secret-input">
        <input
          id={id}
          class="text-field"
          data-testid={`secret-${field.name}`}
          // Chrome ignores "off" on a password field and offers saved logins. Preact's types allow
          // "one-time-code" on text fields only.
          {...({ type: shown ? 'text' : 'password', autocomplete: 'one-time-code' } as { type: 'text' })}
          value={value}
          disabled={disabled}
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          onInput={(e) => onInput(e.currentTarget.value)}
        />
        <button type="button" class="card-button deny" aria-pressed={shown} aria-label={`Show ${field.label}`} onClick={() => setShown(!shown)}>
          {shown ? 'Hide' : 'Show'}
        </button>
      </div>
    </div>
  );
}
