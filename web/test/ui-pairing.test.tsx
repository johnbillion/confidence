// Pairing, adding servers and device settings, as they work in a browser.
import { fireEvent, screen } from './ui.tsx';
import assert from 'node:assert/strict';
import { FakeServer } from '../src/core/fake-server.ts';
import { realClock } from '../src/core/platform.ts';
import { absent, byTestId, eventually, FakePermissions, gone, paired, run, settle, type } from './ui.tsx';

const LINK = 'confidence://pair?v=1&url=https%3A%2F%2Fralph.tail1234.ts.net%3A7443&name=ralph&id=srv-test';

async function openAddServer() {
  await eventually(() => byTestId('open-settings'));
  fireEvent.click(byTestId('open-settings'));
  fireEvent.click(byTestId('add-server'));
  await eventually(() => byTestId('link-input'));
}

const unreachable = () => {
  const s = new FakeServer(realClock);
  s.reachable = false;
  return s;
};

await run(
  "when its own server can't be reached, first run says so and a pasted link pairs",
  async (t) => {
    await eventually(() => byTestId('self-pair-error'));
    type('link-input', 'ralph.tail1234.ts.net');
    fireEvent.click(byTestId('pair'));
    await eventually(() => screen.getByText(/isn't a Confidence pairing link/));
    assert.deepEqual(paired(t), []);

    type('link-input', LINK);
    fireEvent.click(byTestId('pair'));
    await eventually(() => byTestId('new-session'));
    assert.deepEqual(paired(t), [['srv-test', 'https://ralph.tail1234.ts.net:7443']]);
  },
  { server: unreachable() },
);

await run(
  'with no server of its own (the desktop app), first run asks for a link and connects to nothing until then',
  async (t) => {
    await eventually(() => screen.getByText('Pair with a server'));
    absent(screen.queryByTestId('self-pairing'), 'self-pairing spinner');
    assert.equal(t.hub.state.pairingSelf, null);

    type('link-input', LINK);
    fireEvent.click(byTestId('pair'));
    await eventually(() => byTestId('new-session'));
    assert.deepEqual(paired(t), [['srv-test', 'https://ralph.tail1234.ts.net:7443']]);
  },
  { selfUrl: null },
);

await run('add another server from Settings with its link', async (t) => {
  await openAddServer();
  type('link-input', LINK);
  fireEvent.click(byTestId('pair'));
  await eventually(() => screen.getByText('Paired with ralph'));
  await eventually(() => assert.equal(screen.getAllByTestId('server-row').length, 2));
  assert.equal(t.hub.state.currentKey, 'srv-test');
  // With two servers, Home names the current one and can switch.
  fireEvent.click(byTestId('back'));
  await eventually(() => byTestId('server-switch'));
});

await run('pairing the same server again updates it instead of adding it twice', async (t) => {
  await openAddServer();
  type('link-input', LINK);
  fireEvent.click(byTestId('pair'));
  await eventually(() => assert.equal(paired(t).length, 2));

  // The server moved to port 443.
  await eventually(() => byTestId('add-server'));
  fireEvent.click(byTestId('add-server'));
  await eventually(() => byTestId('link-input'));
  type('link-input', LINK.replace('%3A7443', ''));
  fireEvent.click(byTestId('pair'));
  await eventually(() => assert.ok(paired(t).some(([, url]) => url === 'https://ralph.tail1234.ts.net')));
  assert.equal(paired(t).length, 2);
});

await run(
  "a pasted web app address pairs with the server's own id and name",
  async (t) => {
    await eventually(() => byTestId('link-input'));
    type('link-input', 'https://Ralph.tail1234.ts.net:7443/session/fake/s-1');
    fireEvent.click(byTestId('pair'));
    await eventually(() => byTestId('new-session'));
    assert.deepEqual(paired(t), [['fake', 'https://ralph.tail1234.ts.net:7443']]);
  },
  { selfUrl: null },
);

await run(
  "a web app address that can't be reached says so",
  async (t) => {
    await eventually(() => byTestId('link-input'));
    type('link-input', 'https://ralph.tail1234.ts.net:7443/');
    fireEvent.click(byTestId('pair'));
    await eventually(() => screen.getByText(/Couldn't connect to https:\/\/ralph\.tail1234\.ts\.net:7443/));
    assert.deepEqual(paired(t), []);
  },
  { selfUrl: null, server: unreachable() },
);

let qrCode: string | null = 'mailto:someone@example.com';
await run(
  'a QR code image pairs when it holds a pairing link',
  async (t) => {
    await openAddServer();
    const input = byTestId('qr-file-input') as HTMLInputElement;
    const pick = () => {
      Object.defineProperty(input, 'files', { configurable: true, value: [new File(['png'], 'qr.png', { type: 'image/png' })] });
      fireEvent.change(input);
    };
    pick();
    await eventually(() => screen.getByText("That QR code isn't a Confidence pairing code."));

    qrCode = null;
    pick();
    await eventually(() => screen.getByText('No QR code found in that image.'));

    qrCode = LINK;
    pick();
    await eventually(() => assert.equal(paired(t).length, 2));
  },
  { qr: { decode: async () => qrCode } },
);

await run('a pasted QR code image pairs too', async (t) => {
  await openAddServer();
  const paste = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  paste.clipboardData = { files: [new File(['png'], 'qr.png', { type: 'image/png' })], getData: () => '' };
  byTestId('link-input').dispatchEvent(paste);
  await eventually(() => assert.equal(paired(t).length, 2));
}, { qr: { decode: async () => LINK } });

await run('a session link pasted in the link box opens the session', async (t) => {
  await eventually(() => byTestId('new-session'));
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', 'find me');
  fireEvent.click(byTestId('send'));
  await eventually(() => screen.getByText('You said: find me'));
  const id = [...t.server.sessions.keys()][0]!;
  fireEvent.click(byTestId('back'));
  await openAddServer();
  type('link-input', `confidence://session?server=fake&id=${id}`);
  fireEvent.click(byTestId('pair'));
  await eventually(() => screen.getByText('You said: find me'));
  assert.equal(paired(t).length, 1);
});

const permissions = new FakePermissions();
await run(
  'Settings asks for notification permission when the browser has not been asked',
  async (t) => {
    await eventually(() => byTestId('open-settings'));
    fireEvent.click(byTestId('open-settings'));
    await eventually(() => byTestId('setting-notifications.enabled'));
    // Android's other device settings don't show in a browser.
    gone('setting-notifications.importance');
    gone('setting-battery.unrestricted');
    fireEvent.click(byTestId('allow-notifications'));
    await eventually(() => gone('notification-permission'));
    assert.equal(permissions.asked, 1);
    await settle();
    void t;
  },
  { permissions },
);

const denied = new FakePermissions();
denied.value = 'denied';
await run(
  'Settings says how to allow notifications when the browser blocks them',
  async () => {
    await eventually(() => byTestId('open-settings'));
    fireEvent.click(byTestId('open-settings'));
    await eventually(() => screen.getByText(/blocks notifications for this site/));
    gone('allow-notifications');
  },
  { permissions: denied },
);

await run('a web client cannot disconnect its serving origin but can disconnect another server', async (t) => {
  await eventually(() => byTestId('open-settings'));
  fireEvent.click(byTestId('open-settings'));
  gone('disconnect-server');
  const self = t.hub.state.servers[0]!.key;
  assert.equal(t.hub.unpair(self), false);
  t.hub.pair({ serverId: self, name: 'Same server, alternate address', url: 'https://alias.tail1234.ts.net' });
  assert.equal(t.hub.unpair(self), false);
  t.network.set({ hasNetwork: false, hasVpn: false, serverResolves: false });
  t.hub.pair({ serverId: 'another', name: 'Another', url: 'https://another.tail1234.ts.net' });
  await eventually(() => byTestId('disconnect-server'));
  fireEvent.click(byTestId('disconnect-server'));
  await eventually(() => assert.equal(t.hub.state.servers.length, 1));
  assert.equal(t.hub.state.servers[0]!.key, self);
  assert.equal(t.hub.disconnectedServers()[0]?.key, 'another');
});
