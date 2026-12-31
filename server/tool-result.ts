import type { DshSessionEvent } from "../shared/bridge-protocol.js";

// DSH prunes text by replacing one earlier result, retaining its image blocks.
// Neither the tool card nor its images should appear a second time.
export function isPrunedToolResult({ seq, surfaceOp }: DshSessionEvent): boolean {
  return surfaceOp != null && surfaceOp !== "append" && surfaceOp.op === "replace" &&
    surfaceOp.startSeq === surfaceOp.endSeq && surfaceOp.startSeq < seq;
}
