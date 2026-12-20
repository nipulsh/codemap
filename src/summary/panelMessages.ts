/** Messages the summary webview may send. Anything else is dropped. */
export type SummaryPanelMessage = { type: 'reveal'; line: number };

const MAX_LINE = 10_000_000;

export function parseSummaryPanelMessage(msg: unknown): SummaryPanelMessage | undefined {
  if (typeof msg !== 'object' || msg === null) {
    return undefined;
  }
  const m = msg as { type?: unknown; line?: unknown };
  if (m.type !== 'reveal' || typeof m.line !== 'number' || !Number.isInteger(m.line) || m.line < 1 || m.line > MAX_LINE) {
    return undefined;
  }
  return { type: 'reveal', line: m.line };
}
