// The web app inside the Tauri shell, as the Android or Mac app: pairing from links, the address
// fallback, device settings, Tailscale, push registration, shortcuts and the session on screen.
import { fireEvent, screen } from './ui.tsx';
import assert from 'node:assert/strict';
import { Network } from '../src/core/platform.ts';
import type { ShortcutItem } from '../src/core/shortcuts.ts';
import type { Platform } from '../src/app/ui/platform.ts';
import { absent, byTestId, eventually, gone, paired, queryTestId, run as runApp, type, type Launched, type LaunchOptions } from './ui.tsx';

const LINK = 'confidence://pair?v=1&url=https%3A%2F%2Fralph.tail1234.ts.net%3A7443&name=ralph&id=srv-test';

class FakePlatform implements Platform {
  kind: Platform['kind'];
  readonly opened: string[] = [];
  tailscaleOpened = 0;
  notificationRequests = 0;
  readonly menus: string[][] = [];
  /** Whether each native menu was placed by its button rather than at the pointer. */
  readonly anchored: boolean[] = [];
  /** The title the next native menu picks. */
  pick: string | null = null;
  contextMenu?: Platform['contextMenu'];
  constructor(kind: Platform['kind']) {
    this.kind = kind;
    if (kind === 'macos') {
      this.contextMenu = async (items, anchor) => {
        const titles = items.map((i) => i.title ?? '-');
        this.menus.push(titles);
        this.anchored.push(!!anchor);
        const n = this.pick === null ? -1 : titles.indexOf(this.pick);
        return n < 0 ? null : n;
      };
    }
  }
  openScreen(screen: string) {
    this.opened.push(screen);
  }
  openTailscale() {
    this.tailscaleOpened++;
  }
  readonly urls: string[] = [];
  openUrl(url: string) {
    this.urls.push(url);
  }
  async requestNotifications() {
    this.notificationRequests++;
    return true;
  }
}

async function run(name: string, body: (t: Launched, platform: FakePlatform) => Promise<void>, options: LaunchOptions = {}, kind: Platform['kind'] = 'android') {
  const platform = new FakePlatform(kind);
  await runApp(name, (t) => body(t, platform), { platform, ...options });
}

async function pairWithLink(t: Launched) {
  t.hub.pairText(LINK);
  await eventually(() => byTestId('new-session'));
}

await run('an opened pairing link asks "Pair with <name>?" first; Cancel leaves it unpaired', async (t) => {
  await eventually(() => screen.getByText('Pair with a server'));
  screen.getByText(/Tailscale must be on, on this phone and on the server/);
  assert.equal(t.hub.offerPair('https://example.com'), false);
  t.hub.offerPair(LINK);
  await eventually(() => screen.getByText('Pair with ralph?'));
  fireEvent.click(byTestId('pair-offer-cancel'));
  await eventually(() => gone('pair-offer'));
  assert.deepEqual(paired(t), []);

  t.hub.offerPair(LINK);
  await eventually(() => byTestId('pair-offer-yes'));
  fireEvent.click(byTestId('pair-offer-yes'));
  await eventually(() => byTestId('new-session'));
  assert.deepEqual(paired(t), [['srv-test', 'https://ralph.tail1234.ts.net:7443']]);
});

await run('Android offers a camera scan; typing an address is a fallback in the menu and pairs with what answers there', async (t) => {
  await eventually(() => byTestId('scan'));
  fireEvent.click(byTestId('pair-more'));
  fireEvent.click(await eventually(() => byTestId('enter-address')));
  type('address-input', 'not an address/with a path');
  fireEvent.click(byTestId('address-connect'));
  await eventually(() => byTestId('address-error'));
  assert.deepEqual(paired(t), []);

  type('address-input', 'ralph.tail1234.ts.net:7443');
  fireEvent.click(byTestId('address-connect'));
  await eventually(() => byTestId('new-session'));
  // The id and name come from the server's welcome.
  assert.deepEqual(paired(t), [['fake', 'https://ralph.tail1234.ts.net:7443']]);
});

await run(
  'the Mac app has no camera scan, but has the address fallback',
  async () => {
    await eventually(() => byTestId('choose-image'));
    absent(queryTestId('scan'), 'scan button');
    byTestId('pair-more');
  },
  {},
  'macos',
);

await run('Settings shows this server\'s pairing link and QR code, to pair another device', async (t) => {
  await pairWithLink(t);
  fireEvent.click(byTestId('open-settings'));
  fireEvent.click(await eventually(() => byTestId('pair-another-device')));
  await eventually(() => byTestId('pair-link-qr'));
  assert.match(byTestId('pair-link-text').textContent ?? '', /^confidence:\/\/pair\?v=1&url=/);
  byTestId('pair-link-copy');
  byTestId('pair-link-save');
  fireEvent.click(byTestId('pair-link-done'));
  await eventually(() => gone('pair-link'));
});

await run(
  'the Mac app sends on Return but not Shift-Return, and Cmd-. stops the turn',
  async (t) => {
    await pairWithLink(t);
    fireEvent.click(byTestId('new-session'));
    await eventually(() => byTestId('message-input'));
    type('message-input', 'approve: ls');
    fireEvent.keyDown(byTestId('message-input'), { key: 'Enter', shiftKey: true });
    assert.equal(t.server.received.some((c) => c.op === 'sessions.create'), false);
    fireEvent.keyDown(byTestId('message-input'), { key: 'Enter' });
    await eventually(() => byTestId('stop'));
    // The key listener is added in an effect, which Preact runs after the Stop button paints.
    await eventually(() => {
      fireEvent.keyDown(document.body, { key: '.', metaKey: true });
      assert.ok(t.server.received.some((c) => c.op === 'sessions.stop'));
    });
  },
  {},
  'macos',
);

await run(
  'the Mac app shows native menus for a session row, right-clicked or from its button',
  async (t, platform) => {
    await pairWithLink(t);
    fireEvent.click(byTestId('new-session'));
    await eventually(() => byTestId('message-input'));
    type('message-input', 'hello');
    fireEvent.keyDown(byTestId('message-input'), { key: 'Enter' });
    await eventually(() => assert.equal(t.server.sessions.size, 1));
    fireEvent.click(byTestId('back'));
    const row = await eventually(() => byTestId('session-row'));
    const [id, s] = [...t.server.sessions][0]!;
    t.server.sessions.set(id, { ...s, unread: false });
    t.server.announceChanged('sessions');
    await eventually(() => assert.equal(t.hub.state.servers[0]!.sessions[0]!.unread, false));
    fireEvent.contextMenu(row);
    await eventually(() => assert.deepEqual(platform.menus, [['Pin', 'Mark as unread', 'Snooze…', 'Settle', 'Delete', 'New session', 'Copy link']]));
    gone('context-menu');
    fireEvent.click(byTestId('row-menu'));
    await eventually(() => assert.equal(platform.menus.length, 2));
    assert.deepEqual(platform.anchored, [false, true]);
    gone('row-settle');
    platform.pick = 'Delete';
    fireEvent.contextMenu(row);
    await eventually(() => assert.ok([...t.server.sessions.values()][0]!.trashedAt));
  },
  {},
  'macos',
);

await run(
  'Android device settings show what the phone allows, with a button to the right Android screen',
  async (t, platform) => {
    await pairWithLink(t);
    fireEvent.click(byTestId('open-settings'));
    await eventually(() => byTestId('setting-notifications.importance'));
    assert.match(byTestId('setting-notifications.importance').textContent ?? '', /On this phone: low/);
    assert.match(byTestId('setting-battery.unrestricted').textContent ?? '', /On this phone: (false|off|no)/i);
    // Notifications are allowed, so there is nothing to open or ask for there.
    absent(queryTestId('open-screen-notifications.enabled'), 'notification settings button');
    absent(queryTestId('allow-notifications'), 'allow button');
    fireEvent.click(byTestId('open-screen-notifications.importance'));
    fireEvent.click(byTestId('open-screen-battery.unrestricted'));
    assert.deepEqual(platform.opened, ['channelNotificationSettings', 'batteryOptimizationSettings']);
    assert.equal(t.server.deviceActual.get('notifications.importance'), 'low');
  },
  { native: { deviceActual: async () => ({ 'notifications.enabled': true, 'notifications.importance': 'low', 'battery.unrestricted': false }) } },
);

await run(
  'with notifications refused, the app offers to ask again and to open its settings',
  async (t, platform) => {
    await pairWithLink(t);
    fireEvent.click(byTestId('open-settings'));
    fireEvent.click(await eventually(() => byTestId('allow-notifications')));
    await eventually(() => assert.equal(platform.notificationRequests, 1));
    fireEvent.click(byTestId('open-screen-notifications.enabled'));
    assert.deepEqual(platform.opened, ['appNotificationSettings']);
  },
  { native: { deviceActual: async () => ({ 'notifications.enabled': false }) } },
);

await run(
  'the Mac app applies launch at login itself, so its switch shows',
  async (t) => {
    await pairWithLink(t);
    fireEvent.click(byTestId('open-settings'));
    await eventually(() => byTestId('switch-app.launchAtLogin'));
    absent(queryTestId('switch-notifications.alertStyle'), 'alert style switch');
    assert.match(byTestId('setting-notifications.alertStyle').textContent ?? '', /On this Mac: alerts/);
  },
  { native: { deviceActual: async () => ({ 'notifications.enabled': true, 'notifications.alertStyle': 'alerts', 'app.launchAtLogin': true }) } },
  'macos',
);

await run(
  "with no VPN, the banner says Tailscale is disconnected and opens the Tailscale app",
  async (t, platform) => {
    t.hub.pairText(LINK);
    await eventually(() => assert.match(byTestId('connection-banner').textContent ?? '', /Tailscale is disconnected/), 10_000);
    fireEvent.click(byTestId('open-tailscale'));
    assert.equal(platform.tailscaleOpened, 1);
  },
  { network: Network.noVpn },
);

await run(
  "with the VPN up but the server's name not resolving, Tailscale is disconnected too",
  async (t) => {
    t.hub.pairText(LINK);
    await eventually(() => assert.equal(t.hub.state.servers[0]?.connection.status, 'tailscaleDown'));
  },
  { native: { resolveHost: async () => false } },
);

await run(
  'in a browser, the Tailscale banner has no button',
  async (t) => {
    t.hub.pairText(LINK);
    await eventually(() => byTestId('connection-banner'), 10_000);
    absent(queryTestId('open-tailscale'), 'Open Tailscale button');
  },
  { network: Network.noVpn, selfUrl: null, platform: undefined },
);

await run(
  'the push token is registered with each server on connect, and again when Firebase changes it',
  async (t) => {
    await pairWithLink(t);
    await eventually(() => assert.deepEqual(t.server.pushTokens, ['fid-1']));
    t.hub.registerPushToken({ token: 'fid-2', platform: 'android' });
    await eventually(() => assert.deepEqual(t.server.pushTokens, ['fid-1', 'fid-2']));
  },
  { native: { pushToken: async () => ({ token: 'fid-1', platform: 'android' }) } },
);

const servers: { id: string; url: string }[][] = [];
await run(
  'the paired servers are handed to the native side, once per change, for answering from a notification',
  async (t) => {
    await eventually(() => assert.deepEqual(servers.at(-1), []));
    await pairWithLink(t);
    await eventually(() => assert.deepEqual(servers.at(-1), [{ id: 'srv-test', url: 'https://ralph.tail1234.ts.net:7443' }]));
    assert.equal(servers.length, 2, 'unchanged servers are not sent again');
  },
  { native: { servers: (list) => servers.push(list) } },
);

const shortcuts: ShortcutItem[][] = [];
const onScreen: (string | null)[] = [];
await run(
  'shortcuts follow the sessions needing you, and the session on screen is reported',
  async (t) => {
    await pairWithLink(t);
    fireEvent.click(byTestId('new-session'));
    type('message-input', 'approve: run the tests');
    fireEvent.click(byTestId('send'));
    await eventually(() => assert.equal(shortcuts.at(-1)?.[0]?.waiting, true));
    const id = t.hub.state.servers[0]!.sessions[0]!.id;
    assert.equal(shortcuts.at(-1)![0]!.link, `confidence://session?server=srv-test&id=${id}`);
    await eventually(() => assert.equal(onScreen.at(-1), `srv-test/${id}`));
    fireEvent.click(byTestId('back'));
    await eventually(() => assert.equal(onScreen.at(-1), null));
  },
  {
    native: {
      shortcuts: async (items) => {
        shortcuts.push(items);
        return true;
      },
      onScreen: (s) => onScreen.push(s),
    },
  },
);

await run('links in messages open in the default browser; links within the app stay in it', async (t, platform) => {
  await pairWithLink(t);
  fireEvent.click(byTestId('new-session'));
  type('message-input', 'see https://example.com/docs');
  fireEvent.click(byTestId('send'));
  const link = await eventually(() => {
    const a = document.querySelector('a[href="https://example.com/docs"]');
    assert.ok(a, 'link shown');
    return a;
  });
  assert.equal(fireEvent.click(link), false, 'the web view does not follow it');
  assert.deepEqual(platform.urls, ['https://example.com/docs']);

  const inApp = document.createElement('a');
  inApp.href = '/settings';
  document.body.append(inApp);
  fireEvent.click(inApp);
  inApp.remove();
  assert.deepEqual(platform.urls, ['https://example.com/docs']);
});

await run('disconnecting the last server returns to pairing and can be undone offline', async (t) => {
  await pairWithLink(t);
  const key = t.hub.state.servers[0]!.key;
  t.network.set(Network.offline);
  const file = t.hub.addFile('kept.txt', 'text/plain', new Uint8Array([65, 66]));
  t.hub.perform('sessions.create', { sessionId: 'queued-offline', prompt: 'queued', config: { agent: 'fake' }, attachments: [{ id: file.id, name: file.name, mimeType: file.mimeType }] }, key);
  t.hub.saveSessionDraft(key, { id: 'kept-draft', text: 'Keep my draft', config: { agent: 'fake' }, attachments: [], updatedAt: 1 });
  fireEvent.click(byTestId('open-settings'));
  fireEvent.click(await eventually(() => byTestId('disconnect-server')));
  await eventually(() => byTestId('first-run'));
  assert.equal(t.hub.state.servers.length, 0);
  assert.equal((await t.persistence.load()).servers.length, 0);
  assert.ok((await t.persistence.load()).files.some(([id]) => id === file.id));
  assert.ok((await t.persistence.load()).outbox.some(item => item.input.sessionId === 'queued-offline'));
  assert.equal(t.hub.disconnectedServers().length, 1);
  await eventually(() => byTestId('disconnected-servers'));
  fireEvent.click(byTestId('reconnect-server'));
  await eventually(() => byTestId('new-session'));
  assert.equal(t.hub.state.servers[0]!.key, key);
  assert.equal(t.hub.state.servers[0]!.sessionDrafts.get('kept-draft')?.text, 'Keep my draft');
  assert.equal(t.hub.disconnectedServers().length, 0);
});
