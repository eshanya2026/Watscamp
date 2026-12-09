import { useEffect, useRef, useState } from 'react';

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * A number that counts up (or down) to its new value when it changes, and shows a brief
 * "+N" bump when it rises, so live report counts visibly tick as receipts arrive.
 */
export function AnimatedCount({ value, duration = 800, showBump = true }: { value: number; duration?: number; showBump?: boolean }) {
  const [shown, setShown] = useState(value);
  const [bump, setBump] = useState<{ amount: number; key: number } | null>(null);
  const from = useRef(value);
  const first = useRef(true);

  useEffect(() => {
    const start = from.current;
    from.current = value;
    if (first.current) { first.current = false; setShown(value); return; }
    if (start === value) return;
    if (showBump && value > start) setBump({ amount: value - start, key: Date.now() });
    if (reducedMotion()) { setShown(value); return; }
    let frame = 0;
    const began = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - began) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setShown(Math.round(start + (value - start) * eased));
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, duration, showBump]);

  return (
    <span className="relative inline-flex items-baseline tabular-nums">
      {shown.toLocaleString('en-IN')}
      {bump && (
        <span key={bump.key} aria-hidden="true" onAnimationEnd={() => setBump(null)}
          className="anim-count-bump absolute -top-1 left-full ml-1.5 whitespace-nowrap rounded-full bg-[#E2F0ED] px-1.5 py-0.5 text-[11px] font-semibold leading-none text-[#074742]">
          +{bump.amount}
        </span>
      )}
    </span>
  );
}
