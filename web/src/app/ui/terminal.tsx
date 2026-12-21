import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { TerminalOpenOutput } from '../../core/protocol.ts';
import { currentServer } from '../hub.ts';
import { ConnectionBanner, Note, TopBar } from './common.tsx';
import { useAppState, useHub } from './context.ts';

const ANSI = /\u001B(\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(\u0007|\u001B\\)|[@-Z\\-_])/g;
const MAX_CHARS = 200_000;

/** Plain text from terminal output: escape codes removed, carriage returns before newlines dropped. */
export function plainTerminalText(s: string): string {
  return s.replace(ANSI, '').replaceAll('\r\n', '\n').replaceAll('\r', '');
}

/**
 * The session's terminal. The shell runs on the server and keeps running when the app is away;
 * on (re)connect the screen attaches from the last offset it has and the server replays the rest.
 */
export function TerminalScreen({ sessionId }: { sessionId: string }) {
  const state = useAppState();
  const hub = useHub();
  const server = currentServer(state);
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const [output, setOutput] = useState('');
  const [exited, setExited] = useState<number | null>(null);
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const end = useRef(0);
  const idRef = useRef<string | null>(null);
  const pre = useRef<HTMLPreElement>(null);
  const serverKey = server?.key;

  useEffect(() => {
    if (!server?.connected) return;
    let live = true;
    hub.read<TerminalOpenOutput>('terminal.open', { sessionId, cols: 80, rows: 40 }, serverKey).then(
      ({ terminal }) => {
        if (!live) return;
        idRef.current = terminal.terminalId;
        setTerminalId(terminal.terminalId);
        setExited(null);
        setError(null);
        hub.sendRaw({ type: 'terminalAttach', terminalId: terminal.terminalId, afterOffset: end.current }, serverKey);
      },
      (e: Error) => live && setError(e.message || "Couldn't open the terminal"),
    );
    return () => {
      live = false;
    };
  }, [server?.connected, serverKey, sessionId]);

  useEffect(
    () =>
      hub.onTerminal(({ message: m }) => {
        if (m.type === 'terminalOutput' && m.terminalId === idRef.current) {
          const skip = Math.min(Math.max(end.current - m.offset, 0), m.data.length);
          if (skip < m.data.length) {
            const text = plainTerminalText(m.data.slice(skip));
            end.current = m.offset + m.data.length;
            setOutput((o) => (o + text).slice(-MAX_CHARS));
          }
        } else if (m.type === 'terminalExit' && m.terminalId === idRef.current) {
          setExited(m.exitCode);
        }
      }),
    [],
  );

  useEffect(
    () => () => {
      if (idRef.current) hub.sendRaw({ type: 'terminalDetach', terminalId: idRef.current }, serverKey);
    },
    [],
  );

  useLayoutEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [output]);

  if (!server) return null;
  const send = (data: string) => {
    if (terminalId) hub.sendRaw({ type: 'terminalInput', terminalId, data }, server.key);
  };
  return (
    <div class="screen">
      <TopBar title="Terminal" back />
      <ConnectionBanner server={server} />
      {error && <Note text={error} testid="terminal-error" />}
      {exited !== null && <Note text={`The shell exited (${exited}). Open the terminal again to start a new one.`} testid="terminal-exited" />}
      <pre class="terminal" ref={pre} data-testid="terminal-output">
        {output}
      </pre>
      <div class="terminal-keys">
        <button type="button" class="text-button" onClick={() => send('\u0003')}>
          Ctrl-C
        </button>
        <button type="button" class="text-button" onClick={() => send('\t')}>
          Tab
        </button>
        <button type="button" class="text-button" aria-label="Previous command" onClick={() => send('\u001B[A')}>
          ↑
        </button>
      </div>
      <form
        class="terminal-input"
        onSubmit={(e) => {
          e.preventDefault();
          send(`${input}\r`);
          setInput('');
        }}
      >
        <input class="text-field mono" data-testid="terminal-input" placeholder="Command" value={input} onInput={(e) => setInput(e.currentTarget.value)} autoComplete="off" spellcheck={false} />
      </form>
    </div>
  );
}
