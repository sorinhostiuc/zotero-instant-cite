/**
 * Everything the add-on has running, so that disabling, updating or removing it
 * stops it. A closed window or a removed menu does not stop a loop that is
 * waiting for a database reply, so each tool asks again just before it saves.
 */

export class OperationCancelled extends Error {
  constructor(message = "Cancelled") {
    super(message);
    this.name = "OperationCancelled";
  }
}

/** One run of a tool. `cancelled` may be set by the user or by the shutdown. */
export interface Operation {
  cancelled: boolean;
}

let stopped = false;
const operations = new Set<Operation>();
const timers = new Set<ReturnType<typeof setTimeout>>();
const windows = new Set<Window>();

export function isShutDown(): boolean {
  return stopped;
}

export function beginOperation(): Operation {
  const op: Operation = { cancelled: stopped };
  operations.add(op);
  return op;
}

export function endOperation(op: Operation): void {
  operations.delete(op);
}

/** Call right before a save, with nothing awaited in between. */
export function ensureActive(op?: Operation): void {
  if (stopped) throw new OperationCancelled("Instant Cite was disabled or updated");
  if (op?.cancelled) throw new OperationCancelled();
}

/** A timeout that the shutdown clears. */
export function later(run: () => void, ms: number): void {
  if (stopped) return;
  const timer = setTimeout(() => {
    timers.delete(timer);
    run();
  }, ms);
  timers.add(timer);
}

/** A window that the shutdown closes. */
export function trackWindow(win: Window): void {
  for (const known of windows) {
    if (known.closed) windows.delete(known);
  }
  windows.add(win);
}

export function shutdownAll(): void {
  stopped = true;
  for (const op of operations) op.cancelled = true;
  operations.clear();
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
  for (const win of windows) {
    try { if (!win.closed) win.close(); } catch { /* already gone */ }
  }
  windows.clear();
}
