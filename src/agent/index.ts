/**
 * The agent tool surface (track O, T54–T60).
 *
 * Headless by construction: nothing under `src/agent/**` imports React or touches the
 * DOM, so the same surface backs an in-tab WebMCP adapter and an out-of-process MCP
 * server (doc §30.2). The presence UI lives in `src/editor/agent/**` and only reads.
 */

export { createAgentToolSurface, grantRefusalText } from "./surface.ts";
export type {
  AgentSurfaceOptions,
  AgentToolSurface,
  CapabilityGrantRoute,
  RevertData,
} from "./surface.ts";

export { createAgentPresence } from "./presence.ts";
export type {
  AgentActivity,
  AgentPresenceOptions,
  AgentPresenceSnapshot,
  AgentPresenceStore,
  AgentPresenceView,
  AgentProposal,
  AgentTransaction,
  ProposalStatus,
} from "./presence.ts";

export {
  TOOL_CAPABILITIES,
  SNAPSHOT_MAX_SIZE,
  LIVE_SOURCE_MAX_SIZE,
  LIVE_SOURCES_GRANT_FLAG,
  applyBridgeOperatorConsent,
  capabilitiesForTool,
} from "./capabilities.ts";

export type { BridgeOperatorConsent } from "./capabilities.ts";

export { DEFAULT_OUTPUT_PORT, outputKey } from "./types.ts";
export type {
  AgentPortName,
  AgentPorts,
  LibraryCatalogue,
  AgentRuntimeMetrics,
  AgentTool,
  AgentToolInfo,
  OutputRef,
  PointsExport,
  ShaderCheck,
  ShaderCheckData,
  ShaderCheckError,
  PreviewExport,
  PreviewImage,
  PreviewImageRequest,
  ToolKind,
  ToolResult,
  ToolStatus,
} from "./types.ts";

export type { PatchToolData } from "./tool-support.ts";
export type {
  AgentEdgeView,
  AgentNodeView,
  GraphView,
  NodeDefinitionDetail,
  NodeDefinitionSummary,
  NodeDetail,
  ProjectSummary,
} from "./tools/read.ts";
export { libraryTools } from "./tools/library.ts";
export type { ExampleDetail, LibraryListing, LibraryTagInfo } from "./tools/library.ts";
export type { LibraryEntry } from "../examples/library-entry.ts";
export type { PreviewImageData } from "./tools/preview.ts";
export { encodeBase64 } from "./tools/preview.ts";
export { graphPatchOperationSchema } from "./schemas.ts";
