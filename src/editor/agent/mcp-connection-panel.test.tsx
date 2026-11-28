// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { McpTransportStatus } from "../../mcp/connections.ts";
import { McpConnectionPanel } from "./mcp-connection-panel.tsx";

afterEach(cleanup);

/**
 * §T1871b part c: when the attached helper was started with the live-sources grant, an
 * agent can be handed camera and screen pictures above thumb size. That is the one thing
 * in this section about what LEAVES the machine, so the person at the keyboard reads it in
 * words where the connection is shown, for as long as it holds, and never otherwise.
 */
const bridge: McpTransportStatus = {
  kind: "bridge",
  label: "Local bridge",
  state: "connected",
  detail: "Attached.",
  toolNames: ["render_preview"],
  lastInvocation: null,
  connect: null,
  disconnect: null,
} as never;

describe("the Connections section says when an agent can see camera pictures (T1871b)", () => {
  it("says so in plain words while the grant is held", () => {
    render(<McpConnectionPanel transports={[bridge]} describeTool={() => null} liveSources />);
    const line = screen.getByTestId("mcp-live-sources");
    expect(line.textContent).toBe("An attached agent can see camera and screen-capture pictures.");
    expect(line.getAttribute("role")).toBe("status");
  });

  it("says nothing of the kind when it is not held", () => {
    render(<McpConnectionPanel transports={[bridge]} describeTool={() => null} liveSources={false} />);
    expect(screen.queryByTestId("mcp-live-sources")).toBeNull();
    expect(screen.queryByText(/camera/i)).toBeNull();
    cleanup();
    render(<McpConnectionPanel transports={[bridge]} describeTool={() => null} />);
    expect(screen.queryByTestId("mcp-live-sources")).toBeNull();
  });
});
