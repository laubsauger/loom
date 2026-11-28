import { Button, PopoverContent, PopoverHeader, PopoverRoot, PopoverTrigger } from "@ui/index.ts";

import type { McpTransportStatus } from "../../mcp/connections.ts";
import { ConnectForm } from "./mcp-connection-panel.tsx";
import styles from "./bridge-chip.module.css";

/**
 * THE AGENT LINK, WHERE IT CAN BE SEEN (T1851b, §V338).
 *
 * Whether an agent drives this document was answered only inside the Agent pane's
 * Connections section, and pairing lived there too. This chip keeps the answer in the top
 * bar, and its popover holds the same pairing form the pane has (`ConnectForm`, not a
 * copy), so the link is one click from anywhere.
 *
 * The state is the LABEL; the dot's colour repeats it (§V19). The one action a state calls
 * for sits beside the label, so it costs one click: Allow for a helper the broker found,
 * Take over when another Loom window holds the bridge's one page slot.
 *
 * Presentational, like the panel: the bridge row and one callback in, nothing decided here.
 */

export interface BridgeChipProps {
  /** The bridge transport's row, as the registry published it. */
  readonly bridge: McpTransportStatus;
  /**
   * Allows this origin to link to the helper the broker found, without the code. Null when
   * there is nothing to allow (no broker, no helper, or already allowed).
   */
  readonly onAllow: (() => void) | null;
}

type ChipView = "attached" | "attaching" | "elsewhere" | "found" | "failed" | "idle";

const LABEL: Readonly<Record<ChipView, string>> = {
  attached: "Agent attached",
  attaching: "Attaching…",
  elsewhere: "Agent in another window",
  found: "Agent helper found",
  failed: "Agent link failed",
  idle: "No agent",
};

const NOTE: Readonly<Record<ChipView, string | null>> = {
  attached: "An agent can edit this document.",
  attaching: null,
  elsewhere: "One Loom window at a time holds the agent link.",
  found: "Allow lets an agent on the local helper edit this document. This browser remembers the choice.",
  failed: null,
  idle: null,
};

function viewOf(bridge: McpTransportStatus, canAllow: boolean): ChipView {
  if (bridge.state === "connected") return "attached";
  if (bridge.state === "connecting") return "attaching";
  if (bridge.takeOver != null) return "elsewhere";
  if (canAllow) return "found";
  return bridge.state === "error" ? "failed" : "idle";
}

export function BridgeChip({ bridge, onAllow }: BridgeChipProps) {
  const view = viewOf(bridge, onAllow !== null);
  const action =
    view === "elsewhere" && bridge.takeOver != null
      ? { label: "Take over", run: bridge.takeOver }
      : view === "found" && onAllow !== null
        ? { label: "Allow", run: onAllow }
        : null;
  const note = NOTE[view];

  return (
    <div className={styles.chip} data-testid="bridge-chip" data-view={view}>
      <PopoverRoot>
        <PopoverTrigger asChild>
          <button type="button" className={styles.trigger} aria-label={`Agent link: ${LABEL[view]}`}>
            <span className={styles.dot} data-view={view} aria-hidden="true" />
            <span className={styles.label}>{LABEL[view]}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className={styles.popover}>
          <PopoverHeader>Agent link</PopoverHeader>
          {note === null ? null : <p className={styles.note}>{note}</p>}
          {/* The row's own sentence: the reason for the state, always (§V288). */}
          <p className={styles.detail} data-testid="bridge-chip-detail">
            {bridge.detail}
          </p>
          {bridge.connect === null ? null : <ConnectForm kind={bridge.kind} onConnect={bridge.connect} />}
          {bridge.disconnect === null ? null : (
            <Button variant="outline" onClick={bridge.disconnect}>
              Disconnect
            </Button>
          )}
        </PopoverContent>
      </PopoverRoot>
      {action === null ? null : (
        <Button variant="outline" onClick={action.run}>
          {action.label}
        </Button>
      )}
    </div>
  );
}
