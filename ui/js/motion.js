export const FRAME_MS = 100;
export const LOOPS = new Set(["unit-orbit-run", "bs-orbit-rot", "shimmer", "dict-pulse"]);

export function createMotion(doc, { now = () => performance.now(), every = setInterval, cancel = clearInterval } = {}) {
  let timer = null;
  const stop = () => {
    if (timer !== null) cancel(timer);
    timer = null;
  };
  const tick = () => {
    const loops = doc.hidden ? [] : doc.getAnimations().filter((a) => LOOPS.has(a.animationName));
    if (!loops.length) return stop();
    const time = now();
    for (const loop of loops) loop.currentTime = time;
  };
  const start = () => {
    if (timer === null && !doc.hidden) timer = every(tick, FRAME_MS);
  };
  doc.addEventListener("animationstart", (e) => LOOPS.has(e.animationName) && start());
  doc.addEventListener("visibilitychange", () => (doc.hidden ? stop() : start()));
  return { tick, running: () => timer !== null };
}
