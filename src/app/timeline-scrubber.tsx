import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import type { FrameInputs } from "@domain/types/backend.ts";
import type { FrameRange } from "@domain/types/graph.ts";
import { frameRangeLength, projectFps } from "@domain/types/graph.ts";
import { Tooltip } from "@ui/primitives/tooltip.tsx";
import { cx } from "@ui/cx.ts";
import { frameRangeLimit, rangeLimitSentence } from "@domain/transport/range-limit.ts";
import { clamp01, frameAtFraction, fractionOfRange } from "./scrubber-math.ts";
import styles from "./timeline-scrubber.module.css";

/**
 * The timeline, in the header (T433).
 *
 * ## Why it is a strip and not a panel
 *
 * The owner's constraint was the whole shape of this: the header does not get taller. So
 * the timeline is a STRIP that occupies the horizontal slack the header already had
 * between the centred transport and the right-hand readouts — one `--control-h` row, the
 * same height as the frame field beside it. A timeline that needed its own band would be
 * a second header, and a second header is the thing that gets reported.
 *
 * ## One value, three meanings
 *
 * `range.end` is the render length, the loop end AND the scrub extent, and it is one
 * number in one place (`ProjectSettings.frameRange`, §V177). Three fields for those three
 * jobs can disagree, and a user who shortened the render and then watched the loop run
 * past it would be right to call that broken. This component neither owns the range nor
 * keeps a copy: it renders the document's value and asks for a new one.
 *
 * ## The scrub seeks LIVE, at most once a display frame (VN76, §V170 as amended)
 *
 * It used to seek once, on release: a seek REPLAYED from frame zero, O(frames), and a seek
 * per pointer sample would have replayed the graph hundreds of times across one drag. VN71
 * made a seek a JUMP — one frame, temporal state carried on — and the owner asked for live
 * scrubbing (2026-10-07: "yes, I want live scrubbing"). So a drag seeks as it goes:
 *
 *  - COALESCED to one seek per animation frame. A pointer move records where the pointer
 *    is; one `requestAnimationFrame` callback seeks to the LATEST position, so positions a
 *    frame never got to render are dropped rather than queued, and a fast drag costs one
 *    render a display frame however many pointer samples arrive. A move that lands on the
 *    frame already sought asks for nothing.
 *  - FINISHED by one seek at release, to where the pointer stopped, so the playhead lands
 *    exactly there whatever the last animation frame caught. A press and release with no
 *    move is that one seek alone.
 *
 * Feedback CARRIES ON THROUGH THE DRAG, accepted by the owner: every seek renders a frame
 * and a feedback graph takes each as its next, so a drag feeds it the frames of its path.
 * That is the scrub TouchDesigner has; `runtime.resetFeedback` starts the trail over.
 *
 * ## §V16
 *
 * The playhead position is SAMPLED from a ref on an interval, like the readout beside it,
 * so ten times a second this strip re-renders and nothing else does. The frame loop
 * pushes nothing.
 */

/** §V16: <= 10 Hz. Matched to the readout's tick so the two never disagree on screen. */
export const SCRUBBER_INTERVAL_MS = 100;

/**
 * T1259 — how far the compositor's playhead may drift from the RENDERED frame before it is
 * put back, in frames. Playing, 1.5: the 10 Hz sample lags the frame it reads by up to one
 * frame, and the loop's wrap adds one frame a lap, so a tolerance under 1 would re-sync on
 * every sample and a tolerance of several would let a seek go unnoticed. Paused, 0.5: a
 * still playhead must sit on its frame.
 */
const DRIFT_PLAYING_FRAMES = 1.5;
const DRIFT_PAUSED_FRAMES = 0.5;

export interface TimelineScrubberProps {
  /** Reads the last rendered frame. A REF read, never a subscription (§V16). */
  readonly latestFrame: () => FrameInputs | null;
  /** The document's in/out points — the ONE range (§V177). */
  readonly range: FrameRange;
  /** Runs `transport.seek`. Absent = the track is inert, because nothing can seek. */
  readonly onSeek?: ((frameIndex: number) => void) | undefined;
  /** Writes `frameRange` through `project.setSettings`. Absent = the ends are read-only. */
  readonly onChangeRange?: ((range: FrameRange) => void) | undefined;
  /** Whether the transport is playing (T1259): only then does the compositor move the playhead. */
  readonly playing?: boolean | undefined;
  /** The timeline's frame rate, which is the speed the compositor runs the playhead at (T1259). */
  readonly fps?: number | undefined;
  /** Groups the current frame with this strip's editable out point and elapsed time. */
  readonly readout?: (endPoint: ReactNode) => ReactNode;
  readonly intervalMs?: number;
}

export function TimelineScrubber({
  latestFrame,
  range,
  onSeek,
  onChangeRange,
  playing = false,
  fps,
  readout,
  intervalMs = SCRUBBER_INTERVAL_MS,
}: TimelineScrubberProps) {
  /**
   * The frame the READOUT of this strip reports — `aria-valuenow` and the keyboard
   * handler's starting point. Sampled at 10 Hz (§V16). The PLAYHEAD does not come from
   * here; see the animations below.
   */
  /*
   * T2082b: a REF, and the attribute is written on the track by the tick below. As state it
   * rendered this strip ten times a second for as long as a document played: both range
   * ends, the track's tooltip, and through `readout` the frame field and its tooltip, for
   * one attribute nobody on screen reads.
   */
  const frameIndexRef = useRef<number | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const elapsedRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  /** Where the pointer is during a drag, as a fraction. Null when nobody is dragging. */
  const dragRef = useRef<number | null>(null);
  /** VN76: the animation frame that will seek to `dragRef`, null when none is scheduled. */
  const liveSeekRef = useRef<number | null>(null);
  /** VN76: the frame this drag last sought, so a move within one frame asks for nothing. */
  const soughtRef = useRef<number | null>(null);
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;

  /**
   * T1259 — THE PLAYHEAD IS A COMPOSITOR ANIMATION, NOT A SCRIPT WRITE PER FRAME.
   *
   * T456 made the playhead move on the display's clock instead of a 10 Hz sample, and
   * T1239 made those per-frame writes transforms instead of `left`/`width`. That was still
   * a SCRIPT write every animation frame, and T1239 measured what one costs on Chromium
   * 151: a full compositor Update, about 0.5 ms, with Layerize at 249–370 ms per 5 s of
   * idle playback. `will-change` and a lone `translateX` did not change it; the write
   * itself is the cost.
   *
   * So each bar runs ONE looping Web Animation over the range, and the compositor moves it.
   * Script touches it only on EVENTS: play and pause, a change of range or rate (a new
   * animation), a drag (`currentTime` follows the pointer), and a drift of more than
   * `DRIFT_PLAYING_FRAMES` between the animation and the frame that was actually RENDERED
   * (§V169). A drift is a seek, a step, or the loop's wrap, which lands once per lap
   * because the out point is shown for a frame before the in point. The check runs on
   * the readout's 10 Hz tick (§V16). No style property is written while it plays, and
   * none while it stands still.
   */
  const animationsRef = useRef<readonly Animation[]>([]);
  // Read inside the sync, which must not be rebuilt on every render to pick these up.
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const rate = projectFps(fps === undefined ? {} : { fps });
  /** VN71: the range-cap sentence for an out point that was clamped, null otherwise. */
  const [outNote, setOutNote] = useState<string | null>(null);
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const durationMs = (Math.max(frameRangeLength(range) - 1, 1) / rate) * 1000;
  const durationRef = useRef(durationMs);
  durationRef.current = durationMs;

  const sync = useCallback((): void => {
    const animations = animationsRef.current;
    if (animations.length === 0) return;
    const duration = durationRef.current;
    const dragging = dragRef.current;
    let target: number;
    if (dragging !== null) {
      target = dragging * duration;
    } else {
      const frame = latestFrame();
      if (frame === null) return;
      target = fractionOfRange(rangeRef.current, frame.frame.frameIndex) * duration;
    }
    const run = playingRef.current && dragging === null;
    const tolerance = (run ? DRIFT_PLAYING_FRAMES : DRIFT_PAUSED_FRAMES) * (1000 / rateRef.current);
    for (const animation of animations) {
      if (!run && animation.playState === "running") animation.pause();
      const at = Number(animation.currentTime ?? 0) % duration;
      if (Math.abs(at - target) > tolerance) animation.currentTime = target;
      if (run && animation.playState !== "running") animation.play();
    }
  }, [latestFrame]);

  useEffect(() => {
    const elapsed = elapsedRef.current;
    const playhead = playheadRef.current;
    if (elapsed === null || playhead === null || typeof playhead.animate !== "function") return;
    const timing: KeyframeAnimationOptions = {
      duration: durationMs,
      iterations: Infinity,
      easing: "linear",
      fill: "both",
    };
    const animations = [
      elapsed.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], timing),
      playhead.animate([{ transform: "translateX(0%)" }, { transform: "translateX(100%)" }], timing),
    ];
    for (const animation of animations) animation.pause();
    animationsRef.current = animations;
    sync();
    return () => {
      for (const animation of animations) animation.cancel();
      animationsRef.current = [];
    };
  }, [durationMs, sync]);

  // Play and pause land at once, not on the next sample.
  useEffect(() => {
    sync();
  }, [playing, sync]);

  useEffect(() => {
    const tick = () => {
      const frame = latestFrame();
      if (frame !== null && frame.frame.frameIndex !== frameIndexRef.current) {
        frameIndexRef.current = frame.frame.frameIndex;
        trackRef.current?.setAttribute("aria-valuenow", String(frame.frame.frameIndex));
      }
      sync();
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, latestFrame, sync]);

  const fractionAt = useCallback((clientX: number): number => {
    const track = trackRef.current;
    if (track === null) return 0;
    const box = track.getBoundingClientRect();
    if (box.width <= 0) return 0;
    return clamp01((clientX - box.left) / box.width);
  }, []);

  const cancelLiveSeek = useCallback((): void => {
    if (liveSeekRef.current === null) return;
    cancelAnimationFrame(liveSeekRef.current);
    liveSeekRef.current = null;
  }, []);
  // A frame scheduled by a drag must not seek after the strip is gone.
  useEffect(() => cancelLiveSeek, [cancelLiveSeek]);

  /** VN76: at most one seek per animation frame, to the LATEST pointer position. */
  const scheduleLiveSeek = useCallback((): void => {
    if (liveSeekRef.current !== null) return;
    liveSeekRef.current = requestAnimationFrame(() => {
      liveSeekRef.current = null;
      const fraction = dragRef.current;
      const seek = onSeekRef.current;
      if (fraction === null || seek === undefined) return;
      const frame = frameAtFraction(rangeRef.current, fraction);
      if (frame === soughtRef.current) return;
      soughtRef.current = frame;
      seek(frame);
    });
  }, []);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (onSeek === undefined || event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = fractionAt(event.clientX);
      soughtRef.current = null;
      sync();
    },
    [fractionAt, onSeek, sync],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (dragRef.current === null) return;
      dragRef.current = fractionAt(event.clientX);
      sync();
      scheduleLiveSeek();
    },
    [fractionAt, scheduleLiveSeek, sync],
  );

  const endDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (dragRef.current === null || onSeek === undefined) return;
      const fraction = fractionAt(event.clientX);
      dragRef.current = null;
      // VN76: the live frame still pending is superseded by this one — see the note at the
      // top of the file. The final seek always lands where the pointer stopped.
      cancelLiveSeek();
      soughtRef.current = null;
      onSeek(frameAtFraction(range, fraction));
    },
    [cancelLiveSeek, fractionAt, onSeek, range],
  );

  const endPoint = (
    <RangeEnd
      label="Out point"
      value={range.end}
      onCommit={
        onChangeRange === undefined
          ? undefined
          : (next) => {
              // VN71: past the range cap (one day at the project rate) the out point lands
              // ON the cap, and the field says why until the next commit.
              const limit = frameRangeLimit(rate);
              setOutNote(next > limit ? rangeLimitSentence(next, rate) : null);
              const end = Math.min(next, limit);
              if (end > range.start) onChangeRange({ start: range.start, end });
            }
      }
      note={outNote}
    />
  );

  // What a render of this strip writes: the value the tick last wrote, so React leaves the attribute alone.
  const shownFrame = frameIndexRef.current;
  const seekable = onSeek !== undefined;

  return (
    <div className={styles.scrubber} role="group" aria-label="Timeline">
      <RangeEnd
        label="In point"
        value={range.start}
        onCommit={
          onChangeRange === undefined
            ? undefined
            : (next) => {
                // The out point must stay after the in point; the schema refuses an
                // inverted range, so clamping here is what stops the field reporting an
                // error the user cannot act on.
                if (next < range.end) onChangeRange({ start: next, end: range.end });
              }
        }
      />

      <Tooltip label="Drag to scrub — feedback carries on from where it is">
        <div
          ref={trackRef}
          className={cx(styles.track, seekable && styles.trackLive)}
          role="slider"
          tabIndex={seekable ? 0 : -1}
          aria-label="Playhead"
          aria-valuemin={range.start}
          aria-valuemax={range.end}
          aria-valuenow={shownFrame ?? range.start}
          aria-disabled={!seekable}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={() => {
            dragRef.current = null;
            cancelLiveSeek();
          }}
          onKeyDown={(event) => {
            const frameIndex = frameIndexRef.current;
            if (onSeek === undefined || frameIndex === null) return;
            // Both directions go through `seek`, including forward. `stepFrame` would be
            // cheaper for +1 and would ALSO advance past the out point, which is a second
            // meaning for the arrow key nobody asked for.
            const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (delta === 0) return;
            event.preventDefault();
            const next = Math.min(range.end, Math.max(range.start, frameIndex + delta));
            onSeek(next);
          }}
        >
          {/* Positioned ONLY by their Web Animations (T1259) — React must not write a style
              on these, or it would fight the compositor for the transform. */}
          <div ref={elapsedRef} className={styles.elapsed} />
          <div ref={playheadRef} className={styles.playhead} />
        </div>
      </Tooltip>

      {readout === undefined ? endPoint : readout(endPoint)}
    </div>
  );
}

/**
 * One end of the range, as a bare editable number.
 *
 * Styled as text until it is hovered or focused, for the reason §V90 gives: this sits in
 * the densest strip in the app, and two boxed inputs either side of the track would read
 * as three controls competing rather than one timeline. The affordance is not lost — it
 * appears on hover, on focus and to a screen reader, which is where §V90 says it belongs.
 */
function RangeEnd({
  label,
  value,
  onCommit,
  note = null,
}: {
  readonly label: string;
  readonly value: number;
  readonly onCommit?: ((next: number) => void) | undefined;
  /** VN71: why the last commit landed somewhere other than where it was typed. */
  readonly note?: string | null;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  const commit = () => {
    const text = draft;
    setDraft(null);
    if (text === null || onCommit === undefined) return;
    const parsed = Number.parseInt(text.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    onCommit(parsed);
  };

  return (
    <input
      className={styles.end}
      aria-label={label}
      inputMode="numeric"
      readOnly={onCommit === undefined}
      {...(note === null ? {} : { title: note, "aria-description": note })}
      value={draft ?? String(value)}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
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
