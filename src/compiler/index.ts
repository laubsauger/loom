/**
 * The graph compiler (§P track E, T24-T33).
 *
 * Turns a `GraphDocument` into a `LogicalExecutionPlan` the backend can build, plus the
 * structured diagnostics the problems tab and the agent tools read. Headless and pure:
 * nothing here touches the DOM, React or the GPU.
 */
export { compileGraph, compileGraphRetaining } from "./compile.ts";
export type { CompileGraphResult } from "./compile.ts";
export { prepareFrameCompiler, rebaseOnValues, structuralParameterKeys } from "./frame-compile.ts";
export { appliesOf, notAMovedLiteral, sameSchema } from "./values-only.ts";
export type { FrameCompiler } from "./frame-compile.ts";
export { MAX_WARM_LAYERS, compileLayerWarmPlan, layerWarmRequest } from "./layer-warm.ts";
export { createCompileMemo } from "./compile-memo.ts";
export type { CompileMemo, CompileMemoOptions, MemoCompile } from "./compile-memo.ts";
export { timelineStructureRequest } from "./timeline-structure.ts";
export { synthesizeSourceReferenceEdges } from "./source-reference-edges.ts";
export type { SourceReferenceEdges } from "./source-reference-edges.ts";
export { CompilerDiagnosticCode, compilerDiagnostic, hasError } from "./diagnostics.ts";
export type { CompilerDiagnosticCodeValue, DiagnosticDetails } from "./diagnostics.ts";

export {
  COMPONENT_ID_SEPARATOR,
  componentPathOf,
  compiledWithoutCatalogue,
  flattenComponents,
  flattenedNodeId,
  redirectSink,
  withSourcePath,
} from "./flatten.ts";
export type { ComponentSource, FlatEndpoint, FlattenRequest, FlattenedGraph } from "./flatten.ts";

export {
  resolveNodeParameters,
  resolveParameterValues,
  validateGraph,
  validateRequiredInputs,
  isTemporalOutput,
} from "./validate.ts";
export type { ParameterResolution, ResolvedNode, ValidatedGraph } from "./validate.ts";

export { orderNodes } from "./topology.ts";
export type { TopologyResult } from "./topology.ts";

export { isDeclaredSink, isDisplaySink, ownsSinkTarget, presentsPicture, pruneToActiveSinks, resolveSinks } from "./prune.ts";
export type { PruneResult, SinkResolution } from "./prune.ts";

export { effectiveMaxResolution, resolveNodeResolution } from "./resolution.ts";
export type { ResolutionInputs, ResolutionOutcome, ResolutionRequest, ResolutionSource } from "./resolution.ts";

export { isDepthFormat, resolveNodeFormat } from "./format.ts";
export type { FormatInputs, FormatOutcome, FormatRequest, FormatSource } from "./format.ts";

export { colorSpaceForFormat, resolveColorSpace } from "./color-space.ts";
export type { ColorSpace, ColorSpaceOutcome, ColorSpaceRequest } from "./color-space.ts";

export { SHARED_SAMPLER_ID, SINK_TARGET_PORT, pingPongResourceId, swapPassId, targetResourceId } from "./resources.ts";

export {
  classifyEdit,
  diffPlans,
  downstreamOf,
  feedbackToReset,
  isUniformOnlyChange,
  targetsToRecreate,
} from "./recompile.ts";
export type { ClassifyContext, GraphEdit, PlanDiff, RecompileDecision, RecompileWork } from "./recompile.ts";

export { asCompilerContext, outputKey } from "./types.ts";
export type {
  ActiveSink,
  CompileEdge,
  CompileRequest,
  CompiledGraph,
  CompiledInputBinding,
  CompiledOutputBinding,
  CompilerNodeContext,
  FeedbackPair,
  PlanEntrySignature,
  ResolvedOutput,
  SinkKind,
} from "./types.ts";
