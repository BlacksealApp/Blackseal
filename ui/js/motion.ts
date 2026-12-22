export const FRAME_MS = 33;
export const LOOPS = new Set(["shimmer", "dict-pulse"]);

interface Clock {
  now?: () => number;
  every?: (tick: () => void, ms: number) => number;
  cancel?: (timer: number) => void;
}

export function createMotion(doc: Document, { now = () => performance.now(), every = setInterval, cancel = clearInterval }: Clock = {}) {
  let timer: number | null = null;
  const stop = () => {
    if (timer !== null) cancel(timer);
    timer = null;
  };
  const tick = () => {
    const loops = doc.hidden ? [] : doc.getAnimations().filter((a) => LOOPS.has((a as CSSAnimation).animationName));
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
