/**
 * Server-side mirror of the reaction-session shape captured by the client
 * (client/src/lib/reactionSession.ts + client/src/types). Kept in sync by hand;
 * the placement route validates incoming JSON against it defensively.
 */

export interface ReactionHold {
  recStart: number;
  recEnd: number;
}

export interface ReactionSegment {
  sourceClipId: string;
  sourceFilePath: string;
  sourceTrimStart: number;
  sourceTrimEnd: number;
  recStart: number;
  recEnd: number;
  holds: ReactionHold[];
}

/** How the source clip and the webcam are arranged in the frame (chosen at record time). */
export type ReactionLayout = "overlay-fill" | "split-screen-top";

export interface ReactionSession {
  recordedDuration: number;
  segments: ReactionSegment[];
  layout?: ReactionLayout;
}
