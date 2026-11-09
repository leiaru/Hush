import type { CaptureDiagnostic, LayoutShape } from "./capture-diagnostic";

/** Only incomplete/unsupported layout errors may be retried. Streaming, input,
 * navigation, identity/order changes and limits remain terminal. Keep unresolved
 * text-node witnesses so recovery cannot silently discard an unknown reply. */
export class CaptureLayoutError extends Error {
  readonly witnesses: { node: Text; text: string }[];
  initialLayout?: LayoutShape;
  diagnosticAttempted = false;
  diagnostic?: CaptureDiagnostic;
  constructor(message: string, nodes: Text[] = [], readonly retryMs = 1500, readonly diagnosticScope?: Element) {
    super(message);
    this.name = "CaptureLayoutError";
    this.witnesses = nodes.map(node => ({ node, text: node.data }));
  }
}
