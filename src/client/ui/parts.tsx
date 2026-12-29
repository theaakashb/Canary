// Small drawings and pieces used on every screen.

import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { BIRD_LABELS, draw, hopFrames, PERCHES, type Mood } from "../lib/bird.ts";
import { pct, sharesLabel, type Shares } from "../lib/format.ts";
import { dayDotsLabel, type DayDots } from "../lib/monitor.ts";

const calm = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : undefined;

/** The large healthy bird sings: 14 beats of 260 ms. Nothing moves with reduced motion. */
function useBeat(on: boolean): number {
  const [beat, setBeat] = useState(0);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => {
      if (calm?.matches || document.hidden) return;
      setBeat((b) => (b + 1) % 14);
    }, 260);
    return () => {
      clearInterval(timer);
      setBeat(0);
    };
  }, [on]);
  return on && !calm?.matches ? beat : 0;
}

/** The bird. `label: false` when a state word stands beside it. */
export function Bird({ mood, mini = false, label }: { mood: Mood; mini?: boolean; label?: string | false }) {
  const beat = useBeat(!mini && mood === "healthy");
  const d = draw(mood, mini, beat);
  const say = label === false ? { "aria-hidden": true as const } : { role: "img" as const, "aria-label": label ?? BIRD_LABELS[mood] };
  return (
    <svg class={`cn-bird cn-${mood}`} viewBox={d.box} {...say}>
      {d.disc ? <circle class="cn-disc" cx="21" cy="21" r={d.disc} /> : null}
      {d.off ? <path class="cn-off" d={d.off} /> : null}
      <path class="cn-perch" d={d.perch} />
      <path class="cn-body" d={d.body} />
      <path class="cn-wing" d={d.wing} />
      <path class="cn-beak" d={d.beak} />
    </svg>
  );
}

/** The small bird on "Add monitor". Every 10 to 30 s it hops to another place on the button, never with reduced motion. */
export function PerchedBird() {
  const el = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let at = 0;
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      timer = setTimeout(() => {
        if (el.current && !calm?.matches && !document.hidden) {
          const to = (at + 1 + Math.floor(Math.random() * (PERCHES - 1))) % PERCHES;
          const frames = hopFrames(at, to);
          el.current.style.transform = frames[frames.length - 1].transform;
          el.current.animate(frames, 280 * Math.abs(to - at));
          at = to;
        }
        wait();
      }, 10_000 + Math.random() * 20_000);
    };
    wait();
    return () => clearTimeout(timer);
  }, []);
  return (
    <span class="cn-perched" ref={el}>
      <Bird mood="healthy" mini label={false} />
    </span>
  );
}

/** A figure in display type: each decimal point drawn as a square, the real point kept for copying. */
export function Fig({ text }: { text: string }) {
  const parts = text.split(".");
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 ? <span class="cn-pt">.</span> : null}
          {p}
        </Fragment>
      ))}
    </>
  );
}

/**
 * Thirty days as dots, oldest left. A day with downtime gets a ring (also
 * today when it was down earlier and is up now), a day without data a short
 * flat dash, and today, when degraded or down right now, a larger filled dot.
 */
export function Days({ dots }: { dots: DayDots }) {
  const x = (i: number) => 6 + 14 * i;
  const nodata = new Set(dots.nodata);
  const data = Array.from({ length: 30 }, (_, i) => i).filter((i) => !nodata.has(i));
  // A zero-length segment with round ends is a dot; a short line is the flat dash.
  const base = data.map((i) => `M${x(i)} 6h0`).join("");
  const dash = dots.nodata.map((i) => `M${x(i) - 4} 6h8`).join("");
  const ring = dots.rings.map((i) => `M${x(i) - 4.6} 6a4.6 4.6 0 1 0 9.2 0a4.6 4.6 0 1 0 -9.2 0`).join("");
  return (
    <svg class="cn-days" viewBox="0 0 420 12" role="img" aria-label={dayDotsLabel(dots)}>
      {base ? <path class="cn-days-base" d={base} stroke-width="8" stroke-linecap="round" /> : null}
      {dash ? <path class="cn-days-none" d={dash} stroke-width="2" stroke-linecap="round" /> : null}
      {ring ? <path class="cn-days-past" stroke-width="1.8" d={ring} /> : null}
      {dots.today ? <path class={`cn-days-today cn-is-${dots.today}`} d={`M${x(29) - 6} 6a6 6 0 1 0 12 0a6 6 0 1 0 -12 0`} /> : null}
    </svg>
  );
}

/** The uptime split: up, degraded, down, always in that order, each share at least 8px wide. */
export function Split({ shares, wide = false }: { shares: Shares; wide?: boolean }) {
  const say = sharesLabel(shares);
  return (
    <span class={`cn-split${wide ? " cn-split-wide" : ""}`} role="img" aria-label={say} title={say}>
      {(["up", "degraded", "down"] as const).map((k, i) =>
        shares[i] > 0 ? <i key={k} class={`cn-split-${k}`} style={{ flex: `${shares[i]} 1 0` }} /> : null,
      )}
    </span>
  );
}

/** The up share with its split under it, or a dash when there is no data. */
export function Uptime({ shares }: { shares: Shares | null }) {
  if (!shares) return <span class="cn-is-quiet" aria-label="No uptime yet">–</span>;
  return (
    <span class="cn-uptime">
      {pct(shares[0])}
      <Split shares={shares} />
    </span>
  );
}

export function Chip({ children, down = false }: { children: ComponentChildren; down?: boolean }) {
  return <span class={`cn-chip${down ? " cn-is-down" : ""}`}>{children}</span>;
}

export function Chevron() {
  return (
    <svg class="cn-chevron" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <path d="M5 2l5 5-5 5" />
    </svg>
  );
}

export function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <path d="M2 2l10 10M12 2L2 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
    </svg>
  );
}

/** A message about a whole page or section. `problem` gives it the red edge and lead-in. */
export function Notice({ lead, children, problem = false, alert = false, action }: {
  lead: string;
  children?: ComponentChildren;
  problem?: boolean;
  alert?: boolean;
  action?: ComponentChildren;
}) {
  return (
    <div class={`cn-notice${problem ? " cn-is-down" : ""}`} role={alert ? "alert" : undefined}>
      <p>
        <strong>{lead}</strong> {children}
      </p>
      {action}
    </div>
  );
}
