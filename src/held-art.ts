import type { Tool, ToolArtFn } from "./types";

/**
 * Built-ins whose held pose becomes constant after a short animation.
 * Key by object so a host can reuse an id or the same art without opting in.
 * Registration lives with the tool to keep the engine entry independent.
 */
export const staticHolds = new WeakMap<Tool, { art: ToolArtFn; after: number }>();
