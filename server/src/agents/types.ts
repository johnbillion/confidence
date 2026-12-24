import type { AgentConfig, AgentInfo, ApprovalKind, Attachment, ApprovalOption, EventBody, Question, SecretRequest, Subagent, TurnOutcome, UsageLimitHit } from '../generated/protocol.ts';

export interface ApprovalRequest {
  kind: ApprovalKind;
  title: string;
  detail?: string;
  options: ApprovalOption[];
  questions?: Question[];
  /** What a request of kind `secret` asks for. Answered with `answerSecret`. */
  secret?: SecretRequest;
  /** The request id to use. Set by agents running in their own process, which pick it themselves. */
  id?: string;
}

export interface ApprovalAnswer {
  optionId: string;
  answers?: Record<string, string>;
}

/** What the server gives an agent adapter to report back with. */
export interface AgentHost {
  /** Report a normalised event. `nativeRef` is the agent's own id for the message or turn, used to fork. */
  emit(body: EventBody, nativeRef?: string): void;
  /** Ask the user. Resolves with their answer; rejects if the turn is stopped. */
  requestApproval(request: ApprovalRequest): Promise<ApprovalAnswer>;
  /** The current turn ended. `usageLimit` is set when it failed because the account ran out of usage. */
  turnEnded(outcome: TurnOutcome, error?: string, usageLimit?: UsageLimitHit): void;
  /**
   * Whether the agent has background work that may start a turn by itself. Send on every change.
   * `waitingFor` names the work in words that follow "Waiting for", when it is known.
   */
  backgroundWork(active: boolean, reason?: 'ci', waitingFor?: string): void;
  /** The agent named the session. Replaces a title made from the prompt, never one the user set. */
  titled(title: string): void;
  /** A subagent started or changed. Send the whole record each time. */
  subagent(subagent: Subagent): void;
  /** Something a subagent did. It never starts a turn and isn't in the session's own events. */
  subagentEvent(subagentId: string, body: EventBody): void;
  /** The agent process went away by itself. */
  exited(detail: string): void;
  log(message: string): void;
}

export interface McpLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface AgentStartOptions {
  cwd: string;
  config: AgentConfig;
  /** The agent's own session id to resume, if any. */
  resume?: string;
  /** Extra environment: PATH with the confidence CLI, CONFIDENCE_TOKEN, CONFIDENCE_URL. */
  env: Record<string, string>;
  mcp: McpLaunch;
  /** App-wide instructions, plus home folder guidance for agents that do not read AGENTS.md. */
  instructions?: string;
  /** Where files attached to messages are saved, outside the working folder. */
  attachmentsDir?: string;
  /** This session's own folder in `attachmentsDir`, where images the agent sees or makes are kept. */
  sessionFilesDir?: string;
}

export interface AgentAdapter {
  readonly canSteer: boolean;
  start(options: AgentStartOptions): Promise<void>;
  /**
   * Start a turn with this message. The adapter calls host.turnEnded when it ends. `text` already
   * lists the attached files' paths; adapters also send the files they can as the agent's own
   * content types. `attachments` comes last so an agent host from an older server still gets the paths.
   */
  startTurn(text: string, messageId: string, attachments?: Attachment[]): Promise<void>;
  /** Add a message to the running turn. Only called when canSteer is true. */
  steer(text: string, messageId: string, attachments?: Attachment[]): Promise<void>;
  interrupt(): Promise<void>;
  /** Apply a config change in place. Returns false if the adapter must restart to apply it. */
  applyConfig(config: AgentConfig): Promise<boolean>;
  nativeSessionId(): string | undefined;
  /**
   * Start this adapter as a fork of another native session, up to and including `upTo`
   * (a native ref recorded with an event). Returns false when the agent cannot fork natively.
   */
  forkFrom(options: AgentStartOptions, sourceId: string, upTo: string | undefined, atEnd: boolean): Promise<boolean>;
  close(): Promise<void>;
}

export interface AgentFactory {
  info(): Promise<AgentInfo>;
  /** Drops cached info, so the next `info()` asks the agent again. */
  forgetInfo?(): void;
  create(host: AgentHost): AgentAdapter;
}

export const allowDenyOptions = (allowAlways = true): ApprovalOption[] => [
  { id: 'allow', label: 'Allow', kind: 'allow' },
  ...(allowAlways ? [{ id: 'always', label: 'Always allow', kind: 'allowAlways' as const }] : []),
  { id: 'deny', label: 'Deny', kind: 'deny' },
];

/**
 * How long an agent waits for a Confidence tool. Some wait for the user, who may be away for hours.
 * The MCP server ends every other call itself.
 */
export const MCP_TIMEOUT_MS = 24 * 3_600_000;

/** The name every adapter gives an MCP tool call, as Claude names them. The clients show it readably. */
export const mcpToolName = (server: string, tool: string) => `mcp__${server}__${tool}`;

/** `mcp__confidence_session__wait_for_tasks` as "confidence session: wait for tasks", or null for any other tool. */
export function readableMcpName(name: string): string | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1]!.replace(/_/g, ' ')}: ${m[2]!.replace(/_/g, ' ')}` : null;
}
