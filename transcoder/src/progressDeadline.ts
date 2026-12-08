/** Abort work that makes no durable progress, even while heartbeats succeed. */
export function progressDeadline(controller: AbortController, timeoutMs = 9 * 60_000) {
  let timer: ReturnType<typeof setTimeout>;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
  };
  reset();
  return { reset, clear: () => clearTimeout(timer) };
}
