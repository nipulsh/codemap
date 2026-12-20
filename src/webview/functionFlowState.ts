/** Pure bookkeeping for the function flow view (testable without React). */

export const MAX_FLOW_HISTORY = 50;

/** Accept a host answer only when it answers the newest request. */
export function acceptFlowResponse(
  latestRequestId: number | undefined,
  responseRequestId: number,
): boolean {
  return latestRequestId !== undefined && latestRequestId === responseRequestId;
}

/** Push a new root key; re-selecting the current root is a no-op. */
export function flowHistoryPush(history: readonly string[], key: string): string[] {
  if (history[history.length - 1] === key) {
    return [...history];
  }
  const next = [...history, key];
  return next.length > MAX_FLOW_HISTORY ? next.slice(next.length - MAX_FLOW_HISTORY) : next;
}

/** Go back one root; the first root stays put. */
export function flowHistoryBack(history: readonly string[]): {
  history: string[];
  current: string | undefined;
} {
  if (history.length <= 1) {
    return { history: [...history], current: history[0] };
  }
  const next = history.slice(0, -1);
  return { history: next, current: next[next.length - 1] };
}

/** Banner text when a function flow could not be drawn in full. */
export function flowTruncationMessage(opts: { layoutTruncated: boolean; maxDepth: number }): string {
  return opts.layoutTruncated
    ? 'Too many calls to draw at once; some branches are hidden. Collapse branches or trace a deeper function.'
    : `Trace stops at depth ${opts.maxDepth}. Pick a deeper function in the list to continue from there.`;
}
