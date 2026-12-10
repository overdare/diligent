// @summary Pull at most one producer chunk at a time, including when cancellation races a stalled producer
export async function* interruptibleBytes(source: AsyncIterable<Uint8Array>, signal: AbortSignal) {
  const it = source[Symbol.asyncIterator]();
  let rejectNext: ((reason: unknown) => void) | undefined;
  const abort = () => {
    rejectNext?.(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  let finished = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = Promise.withResolvers<IteratorResult<Uint8Array>>();
      rejectNext = next.reject;
      Promise.resolve(it.next()).then(next.resolve, next.reject);
      const step = await next.promise;
      rejectNext = undefined;
      if (step.done) {
        finished = true;
        return;
      }
      yield step.value;
    }
  } finally {
    signal.removeEventListener("abort", abort);
    if (!finished) void Promise.resolve(it.return?.()).catch(() => {});
  }
}
