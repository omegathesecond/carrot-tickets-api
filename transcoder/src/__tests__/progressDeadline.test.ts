import { progressDeadline } from '../progressDeadline';

it('aborts a stalled worker despite independent heartbeat activity, and resets only on progress', () => {
  jest.useFakeTimers();
  const controller = new AbortController();
  const deadline = progressDeadline(controller, 1000);
  jest.advanceTimersByTime(900);
  deadline.reset();
  jest.advanceTimersByTime(900);
  expect(controller.signal.aborted).toBe(false);
  // Heartbeats do not reset this deadline.
  jest.advanceTimersByTime(100);
  expect(controller.signal.aborted).toBe(true);
  deadline.clear();
  jest.useRealTimers();
});
