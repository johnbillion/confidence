import type { AgentInfo } from '../generated/protocol.ts';

/** Bound account polling and share concurrent discovery requests. Failures retry after the TTL. */
export function cachedAgentInfo(load: () => Promise<AgentInfo>, ttl = 60_000): () => Promise<AgentInfo> {
  let cached: Promise<AgentInfo> | undefined;
  let expires = 0;
  return () => {
    if (!cached || Date.now() >= expires) {
      expires = Date.now() + ttl;
      cached = load().catch((error) => { cached = undefined; throw error; });
    }
    return cached;
  };
}
