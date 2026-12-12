export function timeout(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => {
    controller.abort();
  }, ms).unref();
  return controller.signal;
}

export function combineSignals(signals: AbortSignal[]): AbortSignal {
  return AbortSignal.any(signals);
}
