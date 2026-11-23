import type { FrameEvaluationInput } from "@domain/types/frame.ts";
import type { LoomBackend } from "@runtime/backend/index.ts";
import type { DispatchInputTiming } from "@runtime/backend/backend-types.ts";
import type { InferenceSources } from "@runtime/execution/inference-sources.ts";
import { DEPTH_PICTURE_CAPTURE, DEPTH_PICTURE_FOLLOW, DEPTH_PICTURE_PUBLISH } from "@nodes/definitions/index.ts";

/**
 * T1831b — THE THREE GATES BEHIND A MODEL NODE'S PICTURE OUTPUT (see `DEPTH_PICTURE_KEY`).
 *
 * The node compiles three copy passes; whoever runs its model decides, per frame, which of
 * them run. A pass whose gate says no leaves its target as it was, which is how the node
 * holds the frame it handed the model until that frame's result is shown. Both runtimes
 * (the browser worker in `use-model-inference`, the desktop service in
 * `native-vision-sources`) decide differently and register through here.
 */
export interface PicturePasses {
  /** held → Picture, on the frame a new result is first shown. */
  readonly publish: string;
  /** source → Picture, while there is no result. */
  readonly follow: string;
  /** source → held, on the frame the model input is captured. */
  readonly capture: string;
}

export interface PictureDecisions {
  publish(): boolean;
  follow(): boolean;
  capture(frame: FrameEvaluationInput, timing: DispatchInputTiming): boolean;
}

/** The compiled ids of each node's picture passes, from the plan itself (ids are opaque). */
export function picturePassesOf(
  passes: ReadonlyArray<{ readonly id?: string; readonly nodeId?: string }> | undefined,
): ReadonlyMap<string, PicturePasses> {
  const found = new Map<string, { publish?: string; follow?: string; capture?: string }>();
  for (const pass of passes ?? []) {
    if (pass.id === undefined || pass.nodeId === undefined) continue;
    const role = pass.id.endsWith(DEPTH_PICTURE_PUBLISH) ? "publish"
      : pass.id.endsWith(DEPTH_PICTURE_FOLLOW) ? "follow"
        : pass.id.endsWith(DEPTH_PICTURE_CAPTURE) ? "capture" : undefined;
    if (role === undefined) continue;
    found.set(pass.nodeId, { ...found.get(pass.nodeId), [role]: pass.id });
  }
  const complete = new Map<string, PicturePasses>();
  for (const [nodeId, ids] of found) {
    if (ids.publish === undefined || ids.follow === undefined || ids.capture === undefined) {
      throw new Error(`Node ${nodeId} compiled only part of its Picture output's passes.`);
    }
    complete.set(nodeId, { publish: ids.publish, follow: ids.follow, capture: ids.capture });
  }
  return complete;
}

export function samePicturePasses(a: PicturePasses | undefined, b: PicturePasses | undefined): boolean {
  return a?.publish === b?.publish && a?.follow === b?.follow && a?.capture === b?.capture;
}

/** Registers all three gates; the returned function removes all three. */
export function registerPictureGates(backend: LoomBackend, passes: PicturePasses, decide: PictureDecisions): () => void {
  const offs = [
    backend.registerPassGate(passes.publish, () => decide.publish()),
    backend.registerPassGate(passes.follow, () => decide.follow()),
    backend.registerPassGate(passes.capture, (frame, timing) => decide.capture(frame, timing)),
  ];
  return () => { for (const off of offs) off(); };
}

/**
 * The browser worker's decisions for one node (`createInferenceSources`).
 *
 *   publish  a result generation not yet copied is the one uploaded this frame
 *   follow   no result: the live input, and the next result publishes whatever its number
 *   capture  the render the preprocess gate captured the model input on (`armed`, which
 *            that gate writes: the render index when it opened, nothing when it did not)
 *
 * `published` is the caller's, so it survives a re-registration and is cleared with the
 * backend whose textures it describes.
 */
export function inferencePictureDecisions(
  sources: Pick<InferenceSources, "ready" | "currentFrame">,
  nodeId: string,
  armed: ReadonlyMap<string, number>,
  published: Map<string, number>,
): PictureDecisions {
  return {
    publish: () => {
      const shown = sources.currentFrame(nodeId);
      if (!sources.ready(nodeId) || shown === undefined || shown.frameId === published.get(nodeId)) return false;
      published.set(nodeId, shown.frameId);
      return true;
    },
    follow: () => {
      if (sources.ready(nodeId)) return false;
      published.delete(nodeId);
      return true;
    },
    capture: (_frame, timing) => armed.get(nodeId) === timing.renderIndex,
  };
}
