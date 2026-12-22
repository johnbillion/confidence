import type { SettingEntry, SettingChanger, SettingType } from './generated/protocol.ts';
import type { Store } from './db/store.ts';
import { invalid, OpError } from './util.ts';

export interface SettingDefinition {
  key: string;
  scope: 'server' | 'device';
  type: SettingType;
  allowed?: () => string[];
  description: string;
  changeableBy: SettingChanger;
  default: unknown;
  /** Device settings only the user can change on the device, and the screen to open for it. */
  systemScreen?: string;
  /**
   * A device setting that only one kind of device has. It is listed for a device once that device
   * has reported it, so a Mac never shows battery settings and a phone never shows login items.
   */
  platform?: 'android' | 'macos';
  /** A line about what the setting depends on, worked out each time settings are listed. */
  note?: () => string | undefined;
}

export function settingDefinitions(agentIds: () => string[], pushNote: () => string | undefined = () => undefined): SettingDefinition[] {
  return [
    { key: 'server.name', scope: 'server', type: 'string', description: 'Name shown for this server.', changeableBy: 'userOrAgent', default: '' },
    { key: 'defaults.agent', scope: 'server', type: 'enum', allowed: agentIds, description: 'Agent used for new sessions.', changeableBy: 'userOrAgent', default: 'claude' },
    { key: 'defaults.model', scope: 'server', type: 'string', description: 'Model used for new sessions. Empty means the agent default.', changeableBy: 'userOrAgent', default: '' },
    { key: 'defaults.effort', scope: 'server', type: 'string', description: 'Effort used for new sessions. Empty means the agent default.', changeableBy: 'userOrAgent', default: '' },
    {
      key: 'defaults.permissions',
      scope: 'server',
      type: 'enum',
      allowed: () => ['ask', 'acceptEdits', 'full'],
      description: 'Permissions for new sessions. A guard rail: only you can change it.',
      changeableBy: 'user',
      default: 'ask',
    },
    { key: 'push.enabled', scope: 'server', type: 'boolean', description: 'Notify you when a session needs you, finishes or fails.', changeableBy: 'userOrAgent', default: true, note: pushNote },
    {
      key: 'push.onlyNeedsYou',
      scope: 'server',
      type: 'boolean',
      description: 'Only notify when a session needs you: an approval, a question or a failed turn.',
      changeableBy: 'userOrAgent',
      default: false,
    },
    {
      key: 'notifications.enabled',
      scope: 'device',
      type: 'boolean',
      description: 'Notifications are allowed on this device.',
      changeableBy: 'user',
      default: true,
      systemScreen: 'appNotificationSettings',
    },
    {
      key: 'notifications.importance',
      scope: 'device',
      type: 'enum',
      allowed: () => ['high', 'default', 'low', 'none'],
      description: 'How prominently session notifications show on this device.',
      changeableBy: 'user',
      default: 'high',
      systemScreen: 'channelNotificationSettings',
      platform: 'android',
    },
    {
      key: 'battery.unrestricted',
      scope: 'device',
      type: 'boolean',
      description: 'The app may sync in the background without battery restrictions.',
      changeableBy: 'user',
      default: true,
      systemScreen: 'batteryOptimizationSettings',
      platform: 'android',
    },
    {
      key: 'notifications.alertStyle',
      scope: 'device',
      type: 'enum',
      allowed: () => ['alerts', 'banners', 'none'],
      description: 'How session notifications show on this Mac: alerts stay until dismissed, banners go away.',
      changeableBy: 'user',
      default: 'banners',
      systemScreen: 'notificationSettings',
      platform: 'macos',
    },
    {
      key: 'app.launchAtLogin',
      scope: 'device',
      type: 'boolean',
      description: 'The app opens when you log in, so it keeps syncing and can notify you.',
      changeableBy: 'user',
      default: true,
      systemScreen: 'loginItemsSettings',
      platform: 'macos',
    },
  ];
}

export class Settings {
  private readonly store: Store;
  readonly definitions: SettingDefinition[];

  constructor(store: Store, definitions: SettingDefinition[]) {
    this.store = store;
    this.definitions = definitions;
  }

  definition(key: string, scope: string): SettingDefinition {
    const kind = scope === 'server' ? 'server' : scope.startsWith('device:') ? 'device' : null;
    if (!kind) throw invalid(`Unknown scope ${scope}. Use server or device:<id>.`);
    const def = this.definitions.find((d) => d.key === key && d.scope === kind);
    if (!def) throw new OpError('not_found', `No ${kind} setting ${key}`);
    return def;
  }

  get<T = unknown>(key: string, scope = 'server'): T {
    const def = this.definition(key, scope);
    const v = this.store.getSetting(scope, key);
    return (v === undefined ? def.default : v) as T;
  }

  entry(def: SettingDefinition, scope: string): SettingEntry {
    const e: SettingEntry = {
      key: def.key,
      scope,
      type: def.type,
      description: def.description,
      changeableBy: def.changeableBy,
      value: this.get(def.key, scope),
    };
    if (def.allowed) e.allowed = def.allowed();
    const note = def.note?.();
    if (note) e.note = note;
    if (def.scope === 'device') {
      const actual = this.store.getActual(scope.slice('device:'.length), def.key);
      if (actual !== undefined) e.actual = actual;
      if (def.systemScreen) e.systemScreen = def.systemScreen;
    }
    return e;
  }

  list(scope?: string): SettingEntry[] {
    const scopes = scope ? [scope] : ['server', ...this.store.deviceIds().map((id) => `device:${id}`)];
    const out: SettingEntry[] = [];
    for (const s of scopes) {
      const kind = s === 'server' ? 'server' : 'device';
      for (const def of this.definitions.filter((d) => d.scope === kind)) {
        if (def.platform && this.store.getActual(s.slice('device:'.length), def.key) === undefined) continue;
        out.push(this.entry(def, s));
      }
    }
    return out;
  }

  check(def: SettingDefinition, value: unknown): void {
    const ok =
      def.type === 'boolean' ? typeof value === 'boolean'
      : def.type === 'integer' ? Number.isInteger(value)
      : def.type === 'string' ? typeof value === 'string'
      : typeof value === 'string' && (def.allowed?.() ?? []).includes(value);
    if (!ok) throw invalid(`${def.key} must be ${def.type === 'enum' ? `one of ${(def.allowed?.() ?? []).join(', ')}` : `a ${def.type}`}`);
  }

  set(key: string, scope: string, value: unknown): SettingEntry {
    const def = this.definition(key, scope);
    this.check(def, value);
    this.store.putSetting(scope, key, value);
    return this.entry(def, scope);
  }

  reportActual(deviceId: string, actual: Record<string, unknown>): SettingEntry[] {
    for (const [key, value] of Object.entries(actual)) {
      const def = this.definitions.find((d) => d.key === key && d.scope === 'device');
      if (def) this.store.putActual(deviceId, key, value);
    }
    return this.list(`device:${deviceId}`);
  }
}
