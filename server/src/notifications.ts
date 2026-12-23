// Decides which client shows a notification: the one you are using, or every one once you have been away.
import type { NotificationKind, NotifyMessage, SessionStatus } from './generated/protocol.ts';
import { InvalidTokenError, type PushSender } from './push.ts';
import type { QuickReply } from './questions.ts';
import type { Clock } from './util.ts';

export interface Notice {
  sessionId: string;
  title: string;
  body: string;
  kind: NotificationKind;
  /** Only pushes carry it: Android shows a button per choice. */
  reply?: QuickReply;
}

interface Presence {
  active: boolean;
  sessionId?: string;
  /** When this device last became active: the most recent one is the one you are using. */
  since: number;
  /** When it last reported. A device that stops reporting is no longer active. */
  at: number;
}

export interface NotificationDeps {
  clock: Clock;
  push: PushSender;
  serverId: () => string;
  pushTokens: () => { deviceId: string; token: string }[];
  deletePushToken: (deviceId: string, token: string) => void;
  /** Devices with an open connection. */
  connected: () => string[];
  sendTo: (deviceId: string, message: NotifyMessage) => void;
  sessionStatus: (sessionId: string) => SessionStatus | undefined;
}

export interface NotificationTiming {
  /** How long to wait, when you aren't using any client, before notifying every one. */
  delayMs: number;
  /** A device that reported active longer ago than this is treated as idle. Clients report every minute. */
  staleMs: number;
}

export const defaultTiming: NotificationTiming = { delayMs: 30_000, staleMs: 150_000 };

export class Notifications {
  private readonly presence = new Map<string, Presence>();
  /** Waiting out the delay, one per session: a newer notice replaces an older one. */
  private readonly pending = new Map<string, { notice: Notice; handle: unknown }>();
  private readonly deps: NotificationDeps;
  private readonly timing: NotificationTiming;
  private closed = false;

  constructor(deps: NotificationDeps, timing: Partial<NotificationTiming> = {}) {
    this.deps = deps;
    this.timing = { ...defaultTiming, ...timing };
  }

  /** Returns true when the device has just started showing `sessionId`, so heartbeats don't count as opening it again. */
  setPresence(deviceId: string, active: boolean, sessionId?: string): boolean {
    const now = this.deps.clock.now();
    const before = this.presence.get(deviceId);
    const wasActive = before ? this.isActive(before, now) : false;
    this.presence.set(deviceId, { active, ...(sessionId ? { sessionId } : {}), since: active && wasActive ? before!.since : now, at: now });
    if (!active) return false;
    const opened = !!sessionId && !(wasActive && before!.sessionId === sessionId);
    if (sessionId) this.cancel(sessionId);
    // You came back: what was waiting for you shows here now.
    if (!wasActive) for (const [id, p] of [...this.pending]) {
      this.cancel(id);
      void this.deliver([deviceId], p.notice);
    }
    return opened;
  }

  disconnected(deviceId: string) {
    this.presence.delete(deviceId);
  }

  /** The device you are using, if any. */
  current(): string | undefined {
    const now = this.deps.clock.now();
    const connected = new Set(this.deps.connected());
    let best: [string, Presence] | undefined;
    for (const [id, p] of this.presence) {
      if (!connected.has(id) || !this.isActive(p, now)) continue;
      if (!best || p.since > best[1].since) best = [id, p];
    }
    return best?.[0];
  }

  /** Whether a device in use has the session on screen. */
  viewing(sessionId: string): boolean {
    const now = this.deps.clock.now();
    const connected = new Set(this.deps.connected());
    for (const [id, p] of this.presence) if (connected.has(id) && this.isActive(p, now) && p.sessionId === sessionId) return true;
    return false;
  }

  async notify(notice: Notice): Promise<void> {
    // Turns interrupted while the server stops end after this closes.
    if (this.closed) return;
    const device = this.current();
    if (device) return this.deliver([device], notice);
    this.cancel(notice.sessionId);
    const handle = this.deps.clock.setTimeout(() => {
      this.pending.delete(notice.sessionId);
      void this.flush(notice);
    }, this.timing.delayMs);
    this.pending.set(notice.sessionId, { notice, handle });
  }

  close() {
    this.closed = true;
    for (const id of [...this.pending.keys()]) this.cancel(id);
  }

  private async flush(notice: Notice) {
    const status = this.deps.sessionStatus(notice.sessionId);
    // Answered, or carried on, from somewhere while the notice waited.
    if (notice.kind === 'turnEnded' ? status === 'running' : status !== 'waiting') return;
    const device = this.current();
    const everyone = new Set([...this.deps.connected(), ...this.deps.pushTokens().map((t) => t.deviceId)]);
    await this.deliver(device ? [device] : [...everyone], notice);
  }

  private cancel(sessionId: string) {
    const p = this.pending.get(sessionId);
    if (!p) return;
    this.deps.clock.clearTimeout(p.handle);
    this.pending.delete(sessionId);
  }

  private isActive(p: Presence, now: number) {
    return p.active && now - p.at <= this.timing.staleMs;
  }

  /** A device with a push token gets a push, which wakes it; any other gets a message on its socket. */
  private async deliver(devices: string[], notice: Notice) {
    const now = this.deps.clock.now();
    const tokens = this.deps.pushTokens();
    const connected = new Set(this.deps.connected());
    for (const deviceId of devices) {
      const p = this.presence.get(deviceId);
      if (p && this.isActive(p, now) && p.sessionId === notice.sessionId) continue;
      const token = tokens.find((t) => t.deviceId === deviceId);
      if (token) {
        await this.deps.push.send(token.token, { ...notice, serverId: this.deps.serverId() }).catch((e: unknown) => {
          if (e instanceof InvalidTokenError) this.deps.deletePushToken(deviceId, token.token);
          else console.error(`Push to device ${deviceId} failed: ${e instanceof Error ? e.message : String(e)}`);
        });
      } else if (connected.has(deviceId)) {
        const { reply: _, ...message } = notice;
        this.deps.sendTo(deviceId, { type: 'notify', ...message });
      }
    }
  }
}
