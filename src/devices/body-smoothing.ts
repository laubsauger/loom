/**
 * T1996b — SPEED-ADAPTIVE SMOOTHING of a live body's samples, and the velocity it publishes.
 *
 * HMR Studio's poses carry estimation noise. Measured on two takes (the 20 s replay take and the
 * 10 s webcam take; `docs/body-playout-and-takes-2026-12-01.md` §6): a vertex sits 2.3 to 4.1 mm (RMS) off
 * its own smoothed path while the person barely moves, the velocity a look gets by differencing
 * two frames carries 0.13 to 0.26 m/s of noise there, and the step from one sample to the next
 * reverses direction on a third of them. Its spectrum is flat from 5 Hz to the stream's 15 Hz,
 * where the person's own motion is below 3 Hz. A look that reads that velocity as air, drag or a
 * throw flicks its cards back and forth with it.
 *
 * The filter is the One Euro filter (Casiez, Roussel and Vogel, CHI 2012): a first-order low-pass
 * whose cutoff rises with speed, so a point at rest is smoothed hard and a point in a fast move
 * hardly at all (lag goes as 1 / (2π cutoff)). One per point, every joint and every vertex, with
 * one cutoff for the point's three axes from its speed (a vector), so a point is never smoothed
 * more along one axis than another. A limb moves as one, so neighbouring points get nearly the
 * same cutoff and the mesh keeps its shape: the distance a point lags is v / (2π (minCutoff + β v)),
 * which tends to 1 / (2π β) however fast it goes.
 *
 * It runs once per SAMPLE, on the samples' de-jittered stamps (the playout's cadence, not the
 * arrivals: a late arrival would read as a slow step), before the playout mixes them. So a
 * frame is still a function of its presentation time, at any frame rate, and a take replays
 * exactly (the session feeds it the take's samples in order from the take's start).
 *
 * THE VELOCITY: each sample carries, beside its pose, each point's velocity in m/s: the filtered
 * pose's backward difference, smoothed by the same speed-adaptive low-pass as the pose (so it
 * lags little in a fast move and is steady at rest). The pose pass mixes the two samples'
 * velocities as it mixes their poses. Smoothing off: the velocity is the raw backward difference.
 */

export interface SmoothingSettings {
  /** Off: the samples pass as they came, and the velocity is their raw backward difference. */
  readonly on: boolean;
  /** Hz: the cutoff of a point at rest. Lower is steadier at rest and lags a slow move more. */
  readonly minCutoff: number;
  /** Hz per m/s: how much the cutoff rises with the point's speed. Higher lags a fast move less and lets more noise through it. */
  readonly beta: number;
  /** Hz: the cutoff of the speed estimate the cutoff follows (the paper's d-cutoff). */
  readonly dCutoff: number;
}

/**
 * Chosen on the two takes (`docs/body-playout-and-takes-2026-12-01.md` §6): at rest the residual falls from
 * 3.1 to 1.2 mm and the reversals from a third to a tenth of the steps; a point moving faster
 * than 1 m/s lags its raw path by 13 ms on average (p90 under 20 ms), under a frame at 60 fps.
 */
export const DEFAULT_SMOOTHING: SmoothingSettings = { on: true, minCutoff: 1, beta: 8, dCutoff: 2 };

export const sameSmoothing = (a: SmoothingSettings | undefined, b: SmoothingSettings | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.on === b.on && a.minCutoff === b.minCutoff && a.beta === b.beta && a.dCutoff === b.dCutoff);

/** A Body Mesh In's Smoothing, Min Cutoff, Beta and Speed Cutoff, as the session reads them. */
export function smoothingFromParameters(parameters: Readonly<Record<string, unknown>>): SmoothingSettings {
  const positive = (key: string, fallback: number): number => {
    const value = parameters[key];
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const beta = parameters["beta"];
  return {
    on: parameters["smoothing"] !== false,
    minCutoff: positive("minCutoff", DEFAULT_SMOOTHING.minCutoff),
    beta: typeof beta === "number" && Number.isFinite(beta) && beta >= 0 ? beta : DEFAULT_SMOOTHING.beta,
    dCutoff: positive("dCutoff", DEFAULT_SMOOTHING.dCutoff),
  };
}

/** The share of the way a first-order low-pass at `cutoff` Hz moves in `dt` seconds. */
const alphaOf = (cutoff: number, dt: number): number => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));

/** The shortest step the filter takes: two stamps closer than this are this far apart. */
const MIN_STEP_SECONDS = 0.001;

export interface BodySmoother {
  /**
   * One sample at `stampMs`: `points` (x, y, z triples, every joint then every vertex) is
   * filtered in place, and each point's velocity (m/s) is written into `velocity` (same layout).
   * The first sample, and the first after {@link reset}, passes through at rest.
   */
  next(points: Float32Array, velocity: Float32Array, stampMs: number, settings: SmoothingSettings | undefined): void;
  /** The next sample starts a new motion (a discontinuity): it passes through, at rest. */
  reset(): void;
  /** T1995b's bridge: the motion goes on from `points` (the pose held on screen) at `stampMs`, at rest. */
  hold(points: Float32Array, stampMs: number): void;
}

export function createBodySmoother(): BodySmoother {
  let filtered = new Float64Array(0);
  let speed = new Float64Array(0);
  let smoothVelocity = new Float64Array(0);
  let lastStamp = 0;
  let primed = false;

  const size = (length: number): void => {
    if (filtered.length === length) return;
    filtered = new Float64Array(length);
    speed = new Float64Array(length);
    smoothVelocity = new Float64Array(length);
    primed = false;
  };

  const restAt = (points: Float32Array, stampMs: number): void => {
    size(points.length);
    for (let index = 0; index < points.length; index += 1) filtered[index] = points[index] as number;
    speed.fill(0);
    smoothVelocity.fill(0);
    lastStamp = stampMs;
    primed = true;
  };

  return {
    next(points, velocity, stampMs, settings) {
      size(points.length);
      if (!primed) {
        restAt(points, stampMs);
        velocity.fill(0);
        return;
      }
      const dt = Math.max((stampMs - lastStamp) / 1000, MIN_STEP_SECONDS);
      lastStamp = stampMs;
      if (settings === undefined || !settings.on) {
        for (let index = 0; index < points.length; index += 1) {
          const value = points[index] as number;
          velocity[index] = (value - (filtered[index] as number)) / dt;
          filtered[index] = value;
        }
        speed.fill(0);
        smoothVelocity.fill(0);
        return;
      }
      const speedAlpha = alphaOf(settings.dCutoff, dt);
      for (let at = 0; at + 2 < points.length; at += 3) {
        // The speed estimate: the step from the last filtered pose, low-passed at dCutoff.
        let squared = 0;
        for (let axis = at; axis < at + 3; axis += 1) {
          const raw = ((points[axis] as number) - (filtered[axis] as number)) / dt;
          const estimate = (speed[axis] as number) + speedAlpha * (raw - (speed[axis] as number));
          speed[axis] = estimate;
          squared += estimate * estimate;
        }
        // One cutoff for the point's three axes, from its speed.
        const alpha = alphaOf(settings.minCutoff + settings.beta * Math.sqrt(squared), dt);
        for (let axis = at; axis < at + 3; axis += 1) {
          const before = filtered[axis] as number;
          const after = before + alpha * ((points[axis] as number) - before);
          filtered[axis] = after;
          points[axis] = after;
          // The filtered pose's own step, smoothed as the pose is.
          const step = (after - before) / dt;
          const smoothed = (smoothVelocity[axis] as number) + alpha * (step - (smoothVelocity[axis] as number));
          smoothVelocity[axis] = smoothed;
          velocity[axis] = smoothed;
        }
      }
    },
    reset() {
      primed = false;
    },
    hold(points, stampMs) {
      restAt(points, stampMs);
    },
  };
}
