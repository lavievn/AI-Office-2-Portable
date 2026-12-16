import type { WebSocket, WebSocketServer } from 'ws';
/** One existing socket server, with an invalidation-only subscription for the Hub. */
export function createOfficeBroadcast(wss: WebSocketServer, hubSubscribers: WeakSet<WebSocket>) {
  let pending: NodeJS.Timeout | undefined;
  return (type: string, payload: unknown) => {
    const raw = JSON.stringify({ type, payload });
    let hasHub = false;
    for (const client of wss.clients)
      if (client.readyState === 1) {
        if (hubSubscribers.has(client)) hasHub = true;
        else client.send(raw);
      }
    if (hasHub && !pending) {
      pending = setTimeout(() => {
        pending = undefined;
        for (const client of wss.clients)
          if (client.readyState === 1 && hubSubscribers.has(client))
            client.send('{"type":"communication-invalidated","payload":null}');
      }, 100);
      pending.unref();
    }
  };
}
