import { useAppState, useHub, useNav } from './context.ts';

export function DisconnectServer({ serverKey }: { serverKey: string }) {
  const hub = useHub();
  const nav = useNav();
  if (!hub.canUnpair(serverKey)) return null;
  return <button type="button" class="text-button" data-testid="disconnect-server" onClick={() => {
    if (hub.unpair(serverKey)) nav.show({ name: 'home' });
  }}>Disconnect</button>;
}

/** Persistent local history of disconnections: reconnecting is their Undo. */
export function DisconnectedServers() {
  useAppState();
  const hub = useHub();
  const nav = useNav();
  const rows = hub.disconnectedServers();
  if (!rows.length) return null;
  return <section data-testid="disconnected-servers">
    <h2>Disconnected servers</h2>
    <p>Reconnect to undo a disconnection. Local drafts and queued messages are kept.</p>
    {rows.map(row => <div class="list-item" key={row.key}>
      <span class="list-item-text"><span>{row.name}</span><small>{row.url}</small></span>
      <button type="button" class="text-button" data-testid="reconnect-server" onClick={() => {
        hub.pair({ serverId: row.key, name: row.name, url: row.url });
        nav.show({ name: 'home' });
      }}>Reconnect</button>
    </div>)}
  </section>;
}
