// New playback takes priority over speculative caching. Explicit downloads
// have their own queue and are never cancelled here.
export class MusicCacheQueue {
  private pending?: { timer: ReturnType<typeof setTimeout>; controller: AbortController };

  cancel(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    pending.controller.abort();
  }

  schedule(run: (signal: AbortSignal) => Promise<void>, foreground: boolean): boolean {
    if (this.pending && !foreground) return false;
    this.cancel();
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        await run(controller.signal);
      } catch (err) {
        if (!controller.signal.aborted) console.warn('音频缓存任务失败', (err as Error)?.name);
      } finally {
        if (this.pending?.controller === controller) this.pending = undefined;
      }
    }, 8000);
    this.pending = { timer, controller };
    return true;
  }
}
