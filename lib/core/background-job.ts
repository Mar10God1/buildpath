// Adapted from LifePath lib/background-job.ts @ f664ba8
// Keeps background work out of the way of page loads: wait until the page has loaded, and run in one tab at a time.

/** Resolves once the page has loaded and the browser is idle. */
export function afterPageSettles(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  const idle = () => new Promise<void>((resolve) => {
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(() => resolve(), { timeout: 5000 });
    else window.setTimeout(resolve, 500);
  });
  if (document.readyState === "complete") return idle();
  return new Promise((resolve) => window.addEventListener("load", () => void idle().then(resolve), { once: true }));
}

/** Runs `job` unless another tab of this browser is running it. */
export async function inOneTab(name: string, job: () => Promise<void>): Promise<void> {
  if (!navigator.locks?.request) return job();
  await navigator.locks.request("buildpath:" + name, { ifAvailable: true }, async (lock) => { if (lock) await job(); });
}

/** True when this ran within `hours` in this browser; otherwise records a run. */
export function ranRecently(name: string, hours: number): boolean {
  try {
    const key = "buildpath-last-run:" + name, now = Date.now(), last = Number(localStorage.getItem(key) || 0);
    if (last && now - last < hours * 3600_000) return true;
    localStorage.setItem(key, String(now));
    return false;
  } catch { return false; }
}
