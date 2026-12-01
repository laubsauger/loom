import type { CompiledNodeDescription, NodeDefinition } from "../../domain/types/node-definition.ts";
import type { DrawPassDescriptor } from "../../runtime/backend/plan.ts";
import { cameraPayloadMatrix, viewProjection } from "../../domain/geometry/camera.ts";
import type { CameraPayload } from "../../domain/types/scene.ts";
import { INSTANCE_VERTEX_COUNT, RENDER_INSTANCES_WGSL, renderInstancesWgsl } from "../shaders/render-instances.wgsl.ts";
import { RGBA_TEXTURE } from "./common-ports.ts";
import {
  DANGLING_CAMERA_SUGGESTION,
  danglingCameraRefusal,
  namedCameraWins,
} from "./camera-reference.ts";
import { missingCompileResource, readCompileInputs } from "./compile-context.ts";
import { readColor, readNumber, readVector } from "./parameter-readers.ts";
import { countedDrawSupport, resolveColorMap, resolveGroupPredicate, type GroupBind } from "./points.ts";
import { attributeBinding, POINT_COUNT_RANGE } from "./point-storage.ts";

/**
 * RenderInstances (T299): a procedural primitive on every point — Houdini's copy-to-
 * points idiom without mesh machinery. No new resource kind and no new pass kind: the
 * same vertex-pulled instanced draw renderPoints uses, with a real camera (§V198,
 * T295's matrices), a depth attachment (`depthOutputs`), and 3D primitives generated
 * from the vertex index.
 *
 * Everything animatable is a uniform VALUE (§V5): shape switches by integer, the
 * camera is sixteen floats recomputed from parameters at resolution time, and the
 * whole node recompiles only when `count` (the instance count in the descriptor)
 * changes.
 */

export const INSTANCE_SHAPES = ["quad", "box", "octahedron"] as const;

export type InstanceShape = (typeof INSTANCE_SHAPES)[number];

/**
 * T1063 — THE ONE shape→index map, derived from the tuple's own order (the order the
 * WGSL chunk's branches encode). This mapping used to be written FIVE times as ternary
 * chains falling through to box (three in scene.ts, one in compile.ts, plus the
 * parse-side chain), against this registry sitting module-private — so a fourth shape
 * would have rendered as a box, silently, in the render, the shadow AND the preview.
 * Every site now asks here; adding a shape is one tuple entry plus the chunk's branch.
 */
const SHAPE_INDEX: Record<string, number> = Object.fromEntries(
  INSTANCE_SHAPES.map((shape, index) => [shape, index]),
);

/** The chunk's integer for a shape. Unknown falls to box — the ONE place that rule lives. */
export function instanceShapeIndex(shape: unknown): number {
  return (typeof shape === "string" ? SHAPE_INDEX[shape] : undefined) ?? SHAPE_INDEX["box"]!;
}

/** The stored value, normalized. Unknown falls to "box" — same rule, name side. */
export function parseInstanceShape(value: unknown): InstanceShape {
  return typeof value === "string" && (INSTANCE_SHAPES as readonly string[]).includes(value)
    ? (value as InstanceShape)
    : "box";
}

const DEGREES_TO_RADIANS = Math.PI / 180;


export const renderInstancesNode: NodeDefinition = {
  type: "renderInstances",
  version: 1,
  title: "Render Instances",
  category: "points",
  description:
    "Draws a shaded 3D primitive at every point, depth-tested through a perspective camera. Houdini's copy-to-points, procedurally.",
  tags: ["points", "instances", "render", "3d", "geometry"],
  inputs: [
    {
      id: "points",
      label: "Points",
      type: { kind: "pointset", requires: [{ name: "position", type: "vec3f" }] },
      description: "Needs a vec3f position attribute; everything else rides along.",
    },
    // T457: reference-fed plumbing (V373/V387) — never rendered as a socket; the
    // `camera` PARAMETER names the node and the compiler synthesizes this edge.
    { id: "camera", label: "Camera", optional: true, type: { kind: "camera" } },
  ],
  outputs: [{ id: "out", label: "Out", type: RGBA_TEXTURE }],
  depthOutputs: ["out"],
  sourceReferences: [{ parameter: "camera", input: "camera" }],
  parameters: {
    count: {
      type: "number",
      label: "Count",
      default: 4096,
      min: 1,
      ...POINT_COUNT_RANGE,
      step: 1,
      compileTime: true,
      description: "Instances drawn, clamped by the edge's capacity.",
    },
    shape: {
      type: "enum",
      label: "Shape",
      default: "box",
      options: [
        { value: "quad", label: "Quad" },
        { value: "box", label: "Box" },
        { value: "octahedron", label: "Octahedron" },
      ],
    },
    scale: { type: "number", label: "Scale", default: 0.05, min: 0, range: "floor", description: "Primitive half-extent in world units." },
    rotate: {
      type: "vector",
      size: 3,
      label: "Rotate",
      default: [0, 0, 0],
      min: -360,
      max: 360,
      range: "cyclic",
      description: "Degrees; applied X, then Y, then Z — the published order (§V198).",
    },
    color: {
      type: "color",
      label: "Color",
      default: [1, 1, 1, 1],
      space: "display",
      description:
        "T369: in Map mode a vec4f point attribute drives every instance's colour, LINEAR by declaration (§V313) — the lighting still applies.",
    },
    camera: {
      type: "string",
      label: "Camera",
      default: "",
      description: "Name of a camera node. When set, it replaces the inline eye/look/FOV below.",
    },
    eye: { type: "vector", size: 3, label: "Camera Eye", default: [0, 0, 3], inactiveWhen: namedCameraWins },
    lookAt: { type: "vector", size: 3, label: "Look At", default: [0, 0, 0], inactiveWhen: namedCameraWins },
    fov: { type: "number", label: "FOV", default: 60, min: 1, max: 179, range: "bounded", unit: "degrees", inactiveWhen: namedCameraWins },
    near: { type: "number", label: "Near", default: 0.1, min: 0.001, range: "floor", inactiveWhen: namedCameraWins },
    far: { type: "number", label: "Far", default: 100, min: 0.01, range: "floor", inactiveWhen: namedCameraWins },
    group: {
      type: "string",
      label: "Group",
      default: "",
      compileTime: true,
      description:
        "T333: draw only matching points — a WGSL predicate over p.<attribute>. Referenced attributes bind on demand from the edge. Empty = all.",
    },
  },
  resolutionPolicy: { kind: "project" },
  formatPolicy: { kind: "project" },
  compile(context): CompiledNodeDescription {
    const { nodeId, outputs, inputs, parameters, parameterMaps, resolution } = readCompileInputs(context);
    const target = outputs["out"];
    const points = inputs["points"];
    if (target === undefined || points === undefined) {
      const what = target === undefined ? 'output port "out"' : 'input port "points"';
      return { passes: [], diagnostics: [missingCompileResource(nodeId, what)] };
    }
    if (points.source === undefined) {
      return {
        passes: [],
        diagnostics: [
          {
            severity: "error",
            code: "node.points.source",
            message: `Node "${nodeId}": the points input carries no producer identity; per-attribute buffers cannot be located.`,
            nodeId,
          },
        ],
      };
    }

    // T457 (V387): one camera model everywhere. A NAMED camera arrives as a scene
    // payload on the reference-fed edge and replaces the inline parameters wholesale;
    // unnamed keeps the inline eye/look/FOV exactly as before.
    const referenced = inputs["camera"]?.scene as CameraPayload | undefined;
    // T528: the same refusal, in the same words, from `camera-reference.ts` — two
    // renderers gave two answers to one question and this is the half that is honest.
    const dangling = danglingCameraRefusal(parameters, referenced?.kind === "camera");
    if (dangling !== null) {
      return {
        passes: [],
        diagnostics: [
          {
            severity: "error",
            code: "node.camera.reference",
            message: `Node "${nodeId}": ${dangling}`,
            nodeId,
            suggestion: DANGLING_CAMERA_SUGGESTION,
          },
        ],
      };
    }
    const eye = readVector(parameters, "eye", [0, 0, 3]);
    const center = readVector(parameters, "lookAt", [0, 0, 0]);
    const rotate = readVector(parameters, "rotate", [0, 0, 0]);
    const shapeParameter = parameters["shape"];
    const matrix =
      referenced?.kind === "camera"
        ? cameraPayloadMatrix(referenced, resolution[0] / resolution[1])
        : viewProjection([eye[0] ?? 0, eye[1] ?? 0, eye[2] ?? 3], [center[0] ?? 0, center[1] ?? 0, center[2] ?? 0], {
            fovY: readNumber(parameters, "fov", 60) * DEGREES_TO_RADIANS,
            aspect: resolution[0] / resolution[1],
            near: readNumber(parameters, "near", 0.1),
            far: readNumber(parameters, "far", 100),
          });

    // T369 (§V288): a map is STORABLE on any parameter, and a consumer that cannot honour
    // one says so by name rather than drawing the retained static. `color` is the one this
    // renderer honours; a map anywhere else here would otherwise be a parameter that looks
    // mapped and is not — the exact silence §V288 was written against.
    const unhonoured = Object.keys(parameterMaps).filter((key) => key !== "color").sort();
    if (unhonoured.length > 0) {
      return {
        passes: [],
        diagnostics: unhonoured.map((key) => ({
          severity: "error" as const,
          code: "node.parameter.map",
          message: `Node "${nodeId}": ${key} is in map mode, but renderInstances maps only "color".`,
          nodeId,
          suggestion: "Switch it back to Constant, or drive it through the value graph instead.",
        })),
      };
    }

    // T369/T364 (§V195 as amended): a vec4f attribute drives the whole colour compound.
    const resolvedColor = resolveColorMap(nodeId, parameterMaps["color"], points.pointset, "points");
    if ("refusal" in resolvedColor) return resolvedColor.refusal;
    const mappedColor = resolvedColor.map;

    /* T1076: the position REGION off the edge, refused BY NAME when the edge carries none.
       The old `?? pointPairId(source, "position")` fallback named a per-attribute buffer
       that packing retired — a derived id now resolves to nothing at all. */
    const drawPosition = points.pointset?.pairs["position"];
    if (drawPosition === undefined) {
      return {
        passes: [],
        diagnostics: [
          {
            severity: "error",
            code: "node.points.edge",
            message: `Node "${nodeId}": the points edge carries no resolved position attribute.`,
            nodeId,
          },
        ],
      };
    }

    // T333: the draw-time group. Excluded instances collapse to zero-area primitives.
    const groupSource = typeof parameters["group"] === "string" ? parameters["group"].trim() : "";
    let groupPredicate: { expression: string; binds: ReadonlyArray<GroupBind> } | undefined;
    if (groupSource !== "") {
      const resolvedGroup = resolveGroupPredicate(nodeId, groupSource, points.pointset);
      if ("refusal" in resolvedGroup) return resolvedGroup.refusal;
      groupPredicate = resolvedGroup;
    }

    // T322: a counted edge draws indirectly off the GPU-resident live count.
    const counted = countedDrawSupport(nodeId, points.pointset, {
      vertexCount: INSTANCE_VERTEX_COUNT,
      maxInstances: Math.max(1, Math.round(readNumber(parameters, "count", 4096))),
    });
    const pass: DrawPassDescriptor = {
      kind: "draw",
      id: `${nodeId}:instances`,
      shader:
        groupPredicate === undefined && mappedColor === undefined
          ? RENDER_INSTANCES_WGSL
          : renderInstancesWgsl({
              ...(mappedColor === undefined ? {} : { colorMap: true }),
              ...(groupPredicate === undefined
                ? {}
                : {
                    group: {
                      expression: groupPredicate.expression,
                      binds: groupPredicate.binds.map(({ attribute, type }) => ({ attribute, type })),
                    },
                  }),
            }),
      target,
      topology: "triangle-list",
      instances:
        counted?.instances ??
        Math.max(
          1,
          Math.min(
            Math.round(readNumber(parameters, "count", 4096)),
            points.pointset?.capacity ?? Math.round(readNumber(parameters, "count", 4096)),
          ),
        ),
      vertexCount: INSTANCE_VERTEX_COUNT,
      buffers: [
        // The producer's position REGION via the edge map, WRITE half: THIS frame's
        // positions (§V168) — whoever owns the buffer (§V197, by-reference reads).
        attributeBinding("positions", drawPosition),
        ...(mappedColor === undefined ? [] : [attributeBinding("mapColors", mappedColor)]),
        ...(groupPredicate === undefined
          ? []
          : groupPredicate.binds.map((bind) => attributeBinding(`group_${bind.attribute}`, bind))),
      ],
      // A mapped colour LEAVES the uniform block, and the record must follow the struct
      // exactly (the catalogue sweep pins that). The block itself never vanishes here —
      // the camera, rotation, scale and shape are not mappable — which is the one way
      // this differs from the sprite path.
      uniforms: {
        viewProjection: Array.from(matrix),
        ...(mappedColor === undefined ? { color: readColor(parameters, "color", [1, 1, 1, 1]) } : {}),
        rotate: rotate.map((degrees) => (degrees ?? 0) * DEGREES_TO_RADIANS),
        scale: readNumber(parameters, "scale", 0.05),
        shape: SHAPE_INDEX[typeof shapeParameter === "string" ? shapeParameter : "box"] ?? 1,
      },
      uniformBinding: "params",
      nodeId,
    };
    return counted === undefined
      ? { passes: [pass] }
      : { passes: [counted.argsPass, pass], scratch: [counted.scratch] };
  },
};
