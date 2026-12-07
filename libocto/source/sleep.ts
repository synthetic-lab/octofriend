export async function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    // Like other repo timers, this must not keep the process alive on its own.
    timer.unref();
    if (signal?.aborted) return finish();
    signal?.addEventListener("abort", finish, { once: true });
  });
}
