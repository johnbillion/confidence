/** Checks the running page's build, keeping drafts and queued work safe before reloading. */
interface Options { current: string; read: () => Promise<string | null>; ready: () => boolean; reload: () => void }
export class BuildUpdates {
  private checking = false;
  private stopped = false;
  private readonly options: Options;
  constructor(options: Options) { this.options = options; }

  async check(): Promise<void> {
    if (this.checking || this.stopped) return;
    this.checking = true;
    try {
      const next = await this.options.read();
      if (!this.stopped && next && next !== this.options.current && this.options.ready()) {
        this.stopped = true;
        this.options.reload();
      }
    } catch {
      // Offline, an older server, or a deployment in progress: try again later.
    } finally { this.checking = false; }
  }

  stop() { this.stopped = true; }
}

export function watchBuildUpdates(ready: () => boolean): () => void {
  const current = document.querySelector<HTMLMetaElement>('meta[name="confidence-build"]')?.content;
  if (!current) return () => {};
  // Drafts save after 400 ms of typing inactivity; leave time for the IDB transaction too.
  let lastEdit = Date.now();
  const edited = () => { lastEdit = Date.now(); };
  document.addEventListener('input', edited, true);
  const monitor = new BuildUpdates({
    current,
    read: async () => {
      const response = await fetch('/build.json', { cache: 'no-store' });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      return body && typeof body === 'object' && 'id' in body && typeof body.id === 'string' ? body.id : null;
    },
    ready: () => Date.now() - lastEdit >= 1_000 && document.visibilityState === 'visible' && !document.querySelector('dialog[open]') && !document.activeElement?.closest('input, textarea, [contenteditable="true"]') && ready(),
    reload: () => location.reload(),
  });
  const check = () => { void monitor.check(); };
  const timer = setInterval(check, 60_000);
  addEventListener('online', check);
  addEventListener('focus', check);
  document.addEventListener('visibilitychange', check);
  check();
  return () => {
    monitor.stop();
    document.removeEventListener('input', edited, true);
    clearInterval(timer);
    removeEventListener('online', check);
    removeEventListener('focus', check);
    document.removeEventListener('visibilitychange', check);
  };
}
