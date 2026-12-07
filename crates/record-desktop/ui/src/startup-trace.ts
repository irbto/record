// Startup marks for the startup trace of the desktop program. The program
// writes them only when RECORD_STARTUP_TRACE is set. The first_paint mark
// also shows the main window, which starts hidden.

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

export function startupMark(stage: string, since = performance.now()): void {
  const at = performance.timeOrigin + since;
  const invoke = (window as unknown as { __TAURI__?: { core?: { invoke?: Invoke } } }).__TAURI__?.core?.invoke;
  if (invoke) void invoke("startup_mark", { stage, atMs: at }).catch(() => undefined);
}

// The first frame that shows the page: a task queued from the first frame
// callback runs once that frame has been painted.
export function markFirstPaint(): void {
  requestAnimationFrame(() => setTimeout(() => startupMark("first_paint")));
}
