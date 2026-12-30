import { homedir, hostname, userInfo } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

export const SERVER_VERSION = '0.1.0';
export const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const cliPath = join(serverRoot, 'bin/confidence.js');

export interface AcpAgentConfig {
  id: string;
  name: string;
  command: string;
  args?: string[];
}

export interface Config {
  /** Where Confidence keeps its database, tokens and the "No project" folder. */
  dataDir: string;
  /** Home folder: the folder picker starts here. */
  home: string;
  host: string;
  port: number;
  serverName: string;
  /** The operating system user, for links that open a project over SSH. */
  sshUser?: string;
  /** Test mode adds the scripted fake agent. */
  testMode: boolean;
  acpAgents: AcpAgentConfig[];
  trashDays: number;
  /** Run agents in their own detached processes so they outlive a server restart. */
  agentHosts: boolean;
  /** The built web app, served at `/`. */
  webDir: string;
}

/** `userInfo` throws when the user has no passwd entry, as in some containers. */
function osUser(): string | undefined {
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = process.env;
  const home = overrides.home ?? homedir();
  const dataDir = overrides.dataDir ?? env.CONFIDENCE_DATA_DIR ?? join(home, '.confidence');
  let acpAgents: AcpAgentConfig[] = [];
  if (env.CONFIDENCE_ACP_AGENTS) {
    acpAgents = JSON.parse(env.CONFIDENCE_ACP_AGENTS) as AcpAgentConfig[];
  }
  return {
    dataDir,
    home,
    host: '127.0.0.1',
    port: Number(env.CONFIDENCE_PORT ?? 7420),
    serverName: hostname(),
    sshUser: osUser(),
    testMode: env.CONFIDENCE_TEST_MODE === '1',
    acpAgents,
    trashDays: 30,
    agentHosts: env.CONFIDENCE_AGENT_HOSTS !== '0',
    webDir: join(serverRoot, '../web/dist'),
    ...overrides,
  };
}

export const paths = (config: Config) => ({
  db: join(config.dataDir, 'confidence.db'),
  localToken: join(config.dataDir, 'local-token'),
  homeProject: join(config.dataDir, 'home'),
  attachments: join(config.dataDir, 'attachments'),
  acpAgents: join(config.dataDir, 'acp-agents.json'),
  agents: join(config.dataDir, 'agents'),
  firebaseKey: join(config.dataDir, 'firebase-service-account.json'),
});
