// HTTP and WebSocket server. One WebSocket per client; JSON messages from the schema.
import { createServer, type Server, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { App } from './app.ts';
import { authenticate, AuthError, type Caller } from './auth/tailscale.ts';
import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage, type StoredEvent } from './generated/protocol.ts';
import { validate } from './protocol/validate.ts';
import type { TerminalListener } from './terminals.ts';

const HEARTBEAT_MS = 15000;

class Connection {
  readonly ws: WebSocket;
  readonly caller: Caller;
  readonly subscriptions = new Set<string>();
  alive = true;
  readonly terminal: TerminalListener;

  constructor(ws: WebSocket, caller: Caller) {
    this.ws = ws;
    this.caller = caller;
    this.terminal = {
      output: (terminalId, offset, data) => this.send({ type: 'terminalOutput', terminalId, offset, data }),
      exit: (terminalId, exitCode) => this.send({ type: 'terminalExit', terminalId, exitCode }),
    };
  }

  send(msg: ServerMessage) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}

export class Hub {
  private readonly app: App;
  private readonly connections = new Set<Connection>();
  readonly http: Server;
  private readonly wss: WebSocketServer;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(app: App) {
    this.app = app;
    // Room for a message with 10 MB of attachments, which base64 makes about 13.4 MB. OkHttp on
    // Android closes the socket for any message over 16 MiB, so the cap can't go much higher.
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
    this.http = createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    this.http.on('upgrade', (req, socket, head) => void this.upgrade(req, socket, head));
    app.events.onEvent((e) => this.onEvent(e));
    app.onChange((topic, id) => {
      for (const c of this.connections) if (c.caller.kind === 'device') c.send({ type: 'changed', topic, ...(id ? { id } : {}) });
    });
    app.connectedDevices = () => [...this.connections].filter((c) => c.caller.kind === 'device').length;
  }

  async listen(port: number, host: string): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(port, host, () => resolve());
    });
    const addr = this.http.address();
    const actual = typeof addr === 'object' && addr ? addr.port : port;
    this.app.port = actual;
    this.heartbeat = setInterval(() => {
      for (const c of this.connections) {
        if (!c.alive) {
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        c.ws.ping();
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
    return actual;
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (!req.url?.startsWith('/ws')) {
      socket.destroy();
      return;
    }
    let caller: Caller;
    try {
      caller = await authenticate(req, { tailscale: this.app.tailscale, localToken: this.app.localToken, agentTokens: this.app.agentTokens });
    } catch (e) {
      const status = e instanceof AuthError ? e.status : 500;
      socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${(e as Error).message}\n`);
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, caller));
  }

  private accept(ws: WebSocket, caller: Caller) {
    const c = new Connection(ws, caller);
    this.connections.add(c);
    if (caller.kind === 'device') this.app.store.touchDevice(caller.deviceId, caller.deviceName, caller.login, this.app.clock.now());
    ws.on('pong', () => (c.alive = true));
    ws.on('message', (data) => void this.onMessage(c, data.toString()));
    ws.on('close', () => {
      this.connections.delete(c);
      this.app.terminals.detachAll(c.terminal);
    });
    c.send({
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      serverId: this.app.serverId,
      serverName: this.app.settings.get<string>('server.name') || this.app.config.serverName,
      deviceId: caller.kind === 'device' ? caller.deviceId : caller.kind === 'agent' ? `agent:${caller.sessionId}` : 'local',
      user: this.app.ownerLogin,
    });
  }

  private async onMessage(c: Connection, raw: string) {
    c.alive = true;
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      c.send({ type: 'error', error: { code: 'invalid_message', message: 'Not JSON' } });
      return;
    }
    const errors = validate('ClientMessage', msg);
    if (errors.length) {
      c.send({ type: 'error', error: { code: 'invalid_message', message: errors.join('; ') } });
      return;
    }
    switch (msg.type) {
      case 'hello':
        return;
      case 'ping':
        c.send({ type: 'pong', nonce: msg.nonce });
        return;
      case 'command': {
        const result = await this.app.dispatcher.dispatch(c.caller, msg.commandId, msg.op, msg.input);
        c.send(result);
        return;
      }
      case 'subscribe':
        this.subscribe(c, msg.sessionId, msg.afterSequence);
        return;
      case 'unsubscribe':
        c.subscriptions.delete(msg.sessionId);
        return;
      case 'terminalAttach':
        if (!this.app.terminals.attach(msg.terminalId, msg.afterOffset, c.terminal)) c.send({ type: 'terminalExit', terminalId: msg.terminalId, exitCode: -1 });
        return;
      case 'terminalDetach':
        this.app.terminals.detach(msg.terminalId, c.terminal);
        return;
      case 'terminalInput':
        this.app.terminals.input(msg.terminalId, msg.data);
        return;
      case 'terminalResize':
        this.app.terminals.resize(msg.terminalId, msg.cols, msg.rows);
        return;
    }
  }

  private subscribe(c: Connection, sessionId: string, afterSequence: number) {
    const s = this.app.store.getSession(sessionId);
    if (!s) {
      c.send({ type: 'error', error: { code: 'not_found', message: `No session with id ${sessionId}` } });
      return;
    }
    // catchUp flushes and reads synchronously, so no live event can slip between it and subscribing.
    const { events, snapshot } = this.app.events.catchUp(sessionId, afterSequence);
    if (snapshot) {
      c.send({ type: 'snapshot', session: this.app.sessionView(s), events, upToSequence: this.app.events.currentSequence(sessionId) });
    } else {
      for (const event of events) c.send({ type: 'sessionEvent', event });
    }
    c.subscriptions.add(sessionId);
  }

  private onEvent(e: StoredEvent) {
    for (const c of this.connections) if (c.subscriptions.has(e.sessionId)) c.send({ type: 'sessionEvent', event: e });
  }

  async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const c of this.connections) c.ws.terminate();
    this.wss.close();
    await new Promise<void>((r) => this.http.close(() => r()));
  }
}
