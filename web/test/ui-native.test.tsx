// The web app inside the Tauri shell, as the Android or Mac app: pairing from links, the address
// fallback, device settings, Tailscale, push registration, shortcuts and the session on screen.
import { fireEvent, screen } from './ui.tsx';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Network } from '../src/core/platform.ts';
import type { ShortcutItem } from '../src/core/shortcuts.ts';
import type { Platform } from '../src/app/ui/platform.ts';
import { absent, byTestId, eventually, gone, launch, queryTestId, type Launched, type LaunchOptions } from './ui.tsx';

const LINK = 'confidence://pair?v=1&url=https%3A%2F%2Fralph.tail1234.ts.net%3A7443&name=ralph&id=srv-test';

const paired = (t: Launched) => t.hub.state.servers.map((s) => [s.key, s.url]);
const type = (testId: string, text: string) => fireEvent.input(byTestId(testId), { target: { value: text } });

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
  async requestNotifications() {
    this.notificationRequests++;
    return true;
  }
}

async function run(name: string, body: (t: Launched, platform: FakePlatform) => Promise<void>, options: LaunchOptions = {}, kind: Platform['kind'] = 'android') {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  await test(name, async () => {
    const platform = new FakePlatform(kind);
    const t = await launch({ platform, ...options });
    try {
      await body(t, platform);
    } finally {
      t.close();
    }
  });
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
    fireEvent.contextMenu(row);
    await eventually(() => assert.deepEqual(platform.menus, [['Settle', 'Delete', 'New session', 'Copy link']]));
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
  "with no VPN, the banner says Tailscale is off and opens the Tailscale app",
  async (t, platform) => {
    t.hub.pairText(LINK);
    await eventually(() => byTestId('open-tailscale'), 6_000);
    fireEvent.click(byTestId('open-tailscale'));
    assert.equal(platform.tailscaleOpened, 1);
  },
  { network: Network.noVpn },
);

await run(
  "with the VPN up but the server's name not resolving, Tailscale is off too",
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
    await eventually(() => byTestId('connection-banner'), 6_000);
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
