import { describe, expect, it } from "vitest";
import { buildPassLiveness } from "./pass-liveness.ts";
import type { BufferBindingDescriptor, DispatchPassDescriptor, DrawPassDescriptor, PassDescriptor, ResourceDescriptor } from "./plan.ts";
import { wgslFromPlan } from "./wgsl.ts";

/**
 * T2035b — what is HELD in a frame, as a claim about the plan alone: a dispatch runs when
 * something reads what it writes this frame, and only then. Why it matters: a performer's
 * look on a body nobody stands in cost 4 ms of kernel a frame for draws that drew nothing,
 * and the opposite mistake, holding a pass something still reads, is a frozen picture.
 */

type Bound = readonly [name: string, resourceId: string, access: "read" | "read_write", half?: "read" | "write"];

function dispatch(id: string, bound: ReadonlyArray<Bound>, extra: Partial<DispatchPassDescriptor> = {}): DispatchPassDescriptor {
  const declarations = bound.map(([name, , access], index) => `@group(0) @binding(${index}) var<storage, ${access}> ${name}: array<u32>;`).join("\n");
  return {
    kind: "dispatch",
    id,
    entryPoint: "main",
    workgroups: [1, 1, 1],
    shader: wgslFromPlan(`${declarations}\n@compute @workgroup_size(1) fn main() {}`),
    buffers: bound.map(([binding, resourceId, , half]): BufferBindingDescriptor => ({ binding, resourceId, ...(half === undefined ? {} : { half }) })),
    ...extra,
  };
}

function draw(id: string, reads: ReadonlyArray<string>, extra: Partial<DrawPassDescriptor> = {}): DrawPassDescriptor {
  return {
    kind: "draw",
    id,
    shader: wgslFromPlan("// a draw's text is not read here"),
    target: "picture",
    topology: "triangle-list",
    instances: 1,
    buffers: reads.map((resourceId, index) => ({ binding: `b${index}`, resourceId })),
    ...extra,
  };
}

const pair = (id: string): ResourceDescriptor => ({ kind: "bufferPair", id, stride: 4, capacity: 4 });
const swap = (resourceId: string): PassDescriptor => ({ kind: "swap", id: `${resourceId}:swap`, resourceId });
const none = (): boolean => false;
const heldOf = (passes: ReadonlyArray<PassDescriptor>, resources: ReadonlyArray<ResourceDescriptor>, skipped: ReadonlyArray<string>, observed: ReadonlyArray<string> = [], pinned: (id: string) => boolean = none): string[] => {
  const liveness = buildPassLiveness(passes, resources);
  liveness.sweep(new Set(skipped), pinned, observed);
  return [...liveness.held].sort();
};

/** A body's pose, a stateful coat stepped on it (a pair and its swap), and the coat's draw. */
const chain = (name: string): PassDescriptor[] => [
  dispatch(`${name}:pose`, [["out", `${name}:pose`, "read_write"]]),
  dispatch(`${name}:coat`, [["body", `${name}:pose`, "read"], ["last", `${name}:coat`, "read", "read"], ["next", `${name}:coat`, "read_write", "write"]]),
  draw(`${name}:draw`, [`${name}:coat`]),
  swap(`${name}:coat`),
];

describe("a dispatch nothing reads this frame is held (T2035b)", () => {
  it("with no draw skipped nothing is held, whatever the plan: the frame is the one encoded before this existed", () => {
    const passes = [...chain("a"), ...chain("b"), dispatch("reduce", [["points", "a:coat", "read"], ["sum", "reduced", "read_write"]])];
    expect(heldOf(passes, [pair("a:coat"), pair("b:coat")], [])).toEqual([]);
  });

  it("every draw of a chain skipped: its kernels and its swap are held together, and the other chain runs", () => {
    const passes = [...chain("a"), ...chain("b")];
    expect(heldOf(passes, [pair("a:coat"), pair("b:coat")], ["b:draw"])).toEqual(["b:coat", "b:coat:swap", "b:pose"]);
  });

  it("a feeder shared by a drawn and a skipped consumer still runs; only what the skipped one alone reads is held", () => {
    const passes = [
      dispatch("pose", [["out", "pose", "read_write"]]),
      dispatch("fur", [["body", "pose", "read"], ["out", "fur", "read_write"]]),
      dispatch("scales", [["body", "pose", "read"], ["out", "scales", "read_write"]]),
      draw("fur:draw", ["fur"]),
      draw("scales:draw", ["scales"]),
    ];
    expect(heldOf(passes, [], ["scales:draw"])).toEqual(["scales"]);
    expect(heldOf(passes, [], ["scales:draw", "fur:draw"])).toEqual(["fur", "pose", "scales"]);
  });

  it("a geometry skipped in SOME of its draws (a light's sweep, not the camera's picture) keeps every feeder", () => {
    const passes = [dispatch("pose", [["out", "pose", "read_write"]]), draw("camera", ["pose"]), draw("shadow", ["pose"])];
    expect(heldOf(passes, [], ["shadow"])).toEqual([]);
    expect(heldOf(passes, [], ["shadow", "camera"])).toEqual(["pose"]);
  });

  it("a kernel whose result leaves the plan another way (an Analyze's reduction, read back) runs with every draw skipped, and so does what it reads", () => {
    const passes = [
      dispatch("dust", [["out", "dust", "read_write"]]),
      draw("dust:draw", ["dust"]),
      dispatch("analyze", [["points", "dust", "read"], ["sum", "reduced", "read_write"]]),
    ];
    expect(heldOf(passes, [], ["dust:draw"])).toEqual([]);
    // Cut the reduction out and the dust kernel has no reader left: this is what the edge buys.
    expect(heldOf(passes.slice(0, 2), [], ["dust:draw"])).toEqual(["dust"]);
  });

  it("a buffer read from outside the plan (a readback, a preview's draw) keeps its writers and theirs", () => {
    const passes = chain("a");
    expect(heldOf(passes, [pair("a:coat")], ["a:draw"], ["a:coat"])).toEqual([]);
    expect(heldOf(passes, [pair("a:coat")], ["a:draw"], ["a:pose"])).toEqual(["a:coat", "a:coat:swap"]);
  });

  it("a pass its gate decides is never held", () => {
    expect(heldOf(chain("a"), [pair("a:coat")], ["a:draw"], [], (id) => id === "a:coat")).toEqual([]);
  });

  it("a kernel that reads LAST frame's half of another's pair keeps that pair's writer and its swap", () => {
    const passes = [
      ...chain("a"),
      dispatch("trail", [["before", "a:coat", "read", "read"], ["out", "trail", "read_write"]]),
      draw("trail:draw", ["trail"]),
    ];
    expect(heldOf(passes, [pair("a:coat")], ["a:draw"])).toEqual([]);
  });

  it("indirect counts are a read: a draw's arguments pass and a dispatch's workgroup counts follow their reader", () => {
    const passes = [
      dispatch("count", [["out", "counts", "read_write"]]),
      dispatch("args", [["counts", "counts", "read"], ["out", "args", "read_write"]]),
      dispatch("move", [["out", "points", "read_write"]], { workgroups: { indirect: "counts" } }),
      draw("points:draw", ["points"], { instances: { indirect: "args" } }),
    ];
    expect(heldOf(passes, [], [])).toEqual([]);
    expect(heldOf(passes, [], ["points:draw"])).toEqual(["args", "count", "move"]);
  });

  it("a binding whose declaration is not in the text is taken as read and written, so nothing it could feed is held", () => {
    const undeclared: DispatchPassDescriptor = { ...dispatch("mystery", []), buffers: [{ binding: "elsewhere", resourceId: "table" }] };
    const passes = [dispatch("fill", [["out", "table", "read_write"]]), undeclared, dispatch("reduce", [["x", "other", "read_write"]]), draw("d", ["table"])];
    // `mystery` may write the table the draw reads: with the draw live it is live.
    expect(heldOf(passes, [], [])).toEqual([]);
    expect(heldOf(passes, [], ["d"])).toEqual(["fill", "mystery"]);
  });

  it("a node's build passes are one build: held together, live together", () => {
    const build = { build: true, nodeId: "sdf" } as const;
    const passes = [
      dispatch("sdf:clear", [["lattice", "lattice", "read_write"]], build),
      dispatch("sdf:winding", [["winding", "winding", "read_write"]], build),
      dispatch("coat", [["lattice", "lattice", "read"], ["out", "coat", "read_write"]]),
      draw("coat:draw", ["coat"]),
    ];
    expect(heldOf(passes, [], ["coat:draw"])).toEqual(["coat", "sdf:clear", "sdf:winding"]);
    // The winding table has no reader of its own; it runs because its node's other pass does.
    expect(heldOf(passes, [], [])).toEqual([]);
  });

  it("a swap of something a kernel that always runs writes, or of a texture pair, is never held", () => {
    const passes: PassDescriptor[] = [
      dispatch("sim", [["last", "state", "read", "read"], ["next", "state", "read_write", "write"]]),
      swap("state"),
      swap("feedback"),
      ...chain("a"),
    ];
    const resources: ResourceDescriptor[] = [pair("state"), pair("a:coat"), { kind: "pingPong", id: "feedback", size: [4, 4], format: "rgba8unorm" }];
    expect(heldOf(passes, resources, ["a:draw"])).toEqual(["a:coat", "a:coat:swap", "a:pose"]);
  });

  it("says whether a plan can hold anything at all, and whether a buffer's outside reader matters", () => {
    const drawn = buildPassLiveness(chain("a"), [pair("a:coat")]);
    expect(drawn.prunable).toBe(true);
    expect([drawn.holdable("a:coat"), drawn.holdable("a:pose"), drawn.holdable("unknown")]).toEqual([true, true, false]);
    const reduced = buildPassLiveness([dispatch("reduce", [["sum", "reduced", "read_write"]])], []);
    expect([reduced.prunable, reduced.holdable("reduced")]).toEqual([false, false]);
  });

  it("an answer that did not move rebuilds nothing: the held set is the same object with the same members, and the sweep says so (§V1047)", () => {
    const liveness = buildPassLiveness([...chain("a"), ...chain("b")], [pair("a:coat"), pair("b:coat")]);
    expect(liveness.sweep(new Set(["b:draw"]), none, [])).toBe(true);
    const members = [...liveness.held];
    expect(liveness.sweep(new Set(["b:draw"]), none, [])).toBe(false);
    expect(liveness.sweep(new Set(["b:draw"]), none, [])).toBe(false);
    expect([...liveness.held]).toEqual(members);
    expect([liveness.sweeps, liveness.changes]).toEqual([3, 1]);
    expect(liveness.sweep(new Set(), none, [])).toBe(true);
    expect([...liveness.held]).toEqual([]);
  });
});
