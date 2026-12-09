import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ComponentProps, ReactNode } from "react";
import type { FrameInputs } from "@domain/types/backend.ts";
import type { FrameClockVerdict } from "@runtime/telemetry/frame-clock.ts";
import { Tooltip } from "@ui/primitives/tooltip.tsx";
import { frameClockIndicator } from "./frame-clock-indicator.ts";
import styles from "./timeline-readout.module.css";

/** Frame and time from the rendered input, beside the timeline's range (§V169).
 * These samples update only this component at <= 10 Hz (§V16). */

/** §V16: <= 10 Hz. A readout that updates per frame is per-frame data in the tree. */
export const READOUT_INTERVAL_MS = 100;

export interface TimelineReadoutProps {
  /** Reads the last rendered frame. A REF read, never a subscription (§V16). */
  readonly latestFrame: () => FrameInputs | null;
  /** Runs `transport.seek`. Absent = the field is read-only, because nothing can seek. */
  readonly onSeek?: ((frameIndex: number) => void) | undefined;
  /** The scrubber's existing editable out point, paired with the current frame. */
  readonly endPoint?: ReactNode;
  readonly intervalMs?: number;
}

const EM_DASH = "—";

interface Sample {
  readonly frameIndex: number;
  readonly timeSeconds: number;
}

/**
 * T2082b — the sample both fields read, held OUTSIDE the readout's own state. As state of
 * `TimelineReadout` each 10 Hz sample rendered the whole strip: the tooltip around the frame
 * field (a Radix root, trigger, popper and presence) and whatever `endPoint` is. Each field
 * subscribes to this instead and is the only thing a sample renders.
 */
interface SampleStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly get: () => Sample | null;
  readonly set: (next: Sample) => void;
}

function createSampleStore(): SampleStore {
  let sample: Sample | null = null;
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: () => sample,
    set: (next) => {
      if (sample !== null && sample.frameIndex === next.frameIndex && sample.timeSeconds === next.timeSeconds) return;
      sample = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

/**
 * The frame field. It is the tooltip's trigger, so what the tooltip hands its child (its
 * pointer and focus handlers, `data-state`, the ref) arrives here as props and goes on the
 * input; `onBlur` is the one both sides have.
 */
function FrameField({ samples, onSeek, onBlur, ...trigger }: ComponentProps<"input"> & {
  readonly samples: SampleStore;
  readonly onSeek: ((frameIndex: number) => void) | undefined;
}) {
  const sample = useSyncExternalStore(samples.subscribe, samples.get, samples.get);
  const [draft, setDraft] = useState<string | null>(null);

  const commit = useCallback(() => {
    const text = draft;
    setDraft(null);
    if (text === null || onSeek === undefined) return;
    const parsed = Number.parseInt(text.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    onSeek(parsed);
  }, [draft, onSeek]);

  return (
    <input
      {...trigger}
      className={styles.input}
      aria-label="Frame"
      inputMode="numeric"
      value={draft ?? (sample === null ? "" : String(sample.frameIndex))}
      placeholder={EM_DASH}
      readOnly={onSeek === undefined}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={(event) => {
        commit();
        onBlur?.(event);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
          event.currentTarget.blur();
        } else if (event.key === "Escape") {
          event.preventDefault();
          setDraft(null);
          event.currentTarget.blur();
        }
      }}
    />
  );
}

function ElapsedTime({ samples }: { readonly samples: SampleStore }) {
  const sample = useSyncExternalStore(samples.subscribe, samples.get, samples.get);
  return (
    <span className={styles.value} aria-label="Elapsed time">
      {sample === null ? EM_DASH : `${sample.timeSeconds.toFixed(2)}s`}
    </span>
  );
}

export function TimelineReadout({ latestFrame, onSeek, endPoint, intervalMs = READOUT_INTERVAL_MS }: TimelineReadoutProps) {
  const samples = useMemo(createSampleStore, []);

  useEffect(() => {
    const tick = () => {
      const frame = latestFrame();
      if (frame === null) return;
      samples.set({
        frameIndex: frame.frame.frameIndex,
        timeSeconds: frame.frame.timeSeconds,
      });
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, latestFrame, samples]);

  return (
    <div className={styles.readout} role="group" aria-label="Timeline readout">
      <div className={styles.frameRange} role="group" aria-label="Frame position" data-editable={onSeek !== undefined} data-grouped={endPoint !== undefined}>
        <div className={styles.field}>
          {/* §V170 (as amended, VN71) on the surface, in one line: a seek JUMPS and feedback
              carries on, so nobody reads the frame as a replay from the start. */}
          <Tooltip label="Type a frame to seek — feedback carries on from where it is">
            <FrameField samples={samples} onSeek={onSeek} />
          </Tooltip>
        </div>
        {endPoint === undefined ? null : <><span className={styles.separator} aria-hidden="true">/</span>{endPoint}</>}
      </div>

      <div className={styles.field}>
        <ElapsedTime samples={samples} />
      </div>
    </div>
  );
}

/**
 * The clock's dot and its tooltip. Its props are the indicator's own three strings and the
 * verdict's kind, so it renders when the clock's state changes and not with the fps figure
 * beside it (T2082b: that was a Radix tooltip rendered ten times a second).
 */
const ClockDot = memo(function ClockDot({ kind, state, word, description }: {
  readonly kind: string;
  readonly state: string;
  readonly word: string;
  readonly description: string;
}) {
  return (
    <Tooltip label={description}>
      <span className={styles.clock} data-kind={kind} data-state={state}
        data-testid="frame-clock-notice" role="status" aria-label={word}>
        <span className={styles.dot} aria-hidden="true" />
      </span>
    </Tooltip>
  );
});

/** Everything `TimelineMetrics` draws from a sample, as one comparable string. */
function shown(sample: { readonly clock: FrameClockVerdict; readonly hasFrame: boolean }): string {
  const indicator = frameClockIndicator(sample.clock);
  const fps = !sample.hasFrame || sample.clock.kind === "paused" ? null : sample.clock.observedFps;
  return [sample.clock.kind, indicator.state, indicator.word, indicator.description, fps === null ? "" : fps.toFixed(1)].join("\u0000");
}

/** Throughput and clock health belong with GPU/CPU timing, separate from position. */
export function TimelineMetrics({ latestFrame, frameClock, intervalMs = READOUT_INTERVAL_MS }: {
  readonly latestFrame: () => FrameInputs | null;
  readonly frameClock: () => FrameClockVerdict;
  readonly intervalMs?: number;
}) {
  const [sample, setSample] = useState<{ clock: FrameClockVerdict; hasFrame: boolean } | null>(null);
  const clock = sample?.clock ?? null;
  useEffect(() => {
    const tick = () => {
      const next = { clock: frameClock(), hasFrame: latestFrame() !== null };
      // The same reading as the last sample is the same state: nothing to render (T2082b).
      setSample((previous) => (previous !== null && shown(previous) === shown(next) ? previous : next));
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    return () => clearInterval(timer);
  }, [frameClock, intervalMs, latestFrame]);
  const indicator = frameClockIndicator(clock ?? { kind: "paused", realtime: false });
  const fps = !sample?.hasFrame || clock === null || clock.kind === "paused" ? null : clock.observedFps;
  return (
    <div className={styles.field}>
      <ClockDot kind={clock?.kind ?? "paused"} state={indicator.state} word={indicator.word} description={indicator.description} />
      <span className={styles.label}>fps</span>
      <span className={styles.fps} aria-label="Frames per second">{fps === null ? EM_DASH : fps.toFixed(1)}</span>
    </div>
  );
}
