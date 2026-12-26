import type { Tool, ToolArtFn } from "./types";

/**
 * Built-ins whose held pose settles after a swing or is fixed from the start.
 * Key by object so a host can reuse an id or the same art without opting in.
 * Registration lives with the tool to keep the engine entry independent.
 */
export const staticHolds = new WeakMap<
  Tool,
  { art: ToolArtFn; after: number } | { art: ToolArtFn; radius: number }
>();
