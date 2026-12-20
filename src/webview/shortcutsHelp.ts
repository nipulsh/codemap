/** Content of the toolbar "?" help popover: gestures, keys and commands. */
export interface ShortcutItem {
  /** Gesture, key or command title, shown in the left column. */
  keys: string;
  action: string;
}

export interface ShortcutSection {
  id: 'graph' | 'search' | 'toolbar' | 'commands';
  title: string;
  items: ShortcutItem[];
}

export const SHORTCUT_SECTIONS: ShortcutSection[] = [
  {
    id: 'graph',
    title: 'Graph',
    items: [
      { keys: 'Click a folder or file', action: 'Expand or collapse it (a file lists its functions)' },
      { keys: 'Double-click a function', action: 'Expand or collapse it (shows its calls)' },
      { keys: 'Ctrl/Cmd + click a file', action: 'Open the file in the editor' },
      { keys: 'Ctrl/Cmd + double-click a function', action: 'Open the function in the editor at its line' },
      { keys: 'Click a "parsing…" file', action: 'Cancel it (the parse finishes in the background and is cached)' },
      { keys: 'Hover a node', action: 'Highlight its connections and show its full name in the toolbar' },
      { keys: 'Right-click a file or function → Trace', action: 'List its imports and exports on the right; tick rows (or All) to show their lines. Import lines are hidden until traced' },
      { keys: 'Right-click a file → Summarize', action: 'Open a summary of the file (packages, outline, functions, classes…) in a panel on the right' },
      { keys: 'Hover an import edge', action: 'Show the names it imports' },
      { keys: 'Click a node', action: 'Clear its new / modified highlight' },
      { keys: 'Drag on empty canvas', action: 'Move the canvas (any mouse button)' },
      { keys: 'Shift + drag on empty canvas', action: 'Draw a box: select every node it touches' },
      { keys: 'Shift + click a node', action: 'Add it to the selection, or remove it' },
      { keys: 'Drag a selected node', action: 'Move all selected nodes together' },
      { keys: 'Ctrl/Cmd + A', action: 'Select every node shown' },
      { keys: 'Esc on the graph', action: 'Clear the selection' },
      { keys: 'Scroll', action: 'Zoom (buttons bottom-left, minimap bottom-right)' },
    ],
  },
  {
    id: 'search',
    title: 'Search box',
    items: [
      { keys: 'Type', action: 'Highlight matching nodes and list symbols from the whole workspace' },
      { keys: '↑ / ↓', action: 'Move through results' },
      { keys: 'Enter', action: 'Reveal the result in the graph and open it in the editor' },
      { keys: 'Esc', action: 'Close the results' },
    ],
  },
  {
    id: 'toolbar',
    title: 'Toolbar',
    items: [
      { keys: 'Refresh', action: 'Rebuild the graph from disk' },
      { keys: 'Route Trace', action: 'Trace HTTP routes to their handlers' },
      { keys: 'Small / Medium / Large', action: 'Node size' },
      { keys: 'Filter', action: 'Show only some edge types' },
      { keys: 'Flow', action: 'Arrows + moving dashes on import edges, exporting file → importing file' },
      { keys: 'Clean index', action: 'Drop old versions and deleted files from the symbol index' },
      { keys: 'Clear highlights', action: 'Remove all new / modified marks' },
    ],
  },
  {
    id: 'commands',
    title: 'Command palette (Ctrl/Cmd+Shift+P)',
    items: [
      { keys: 'CodeMap: Open Architecture', action: 'Open this panel' },
      { keys: 'CodeMap: Refresh Graph', action: 'Same as Refresh' },
      { keys: 'CodeMap: Open Route Trace', action: 'Open the route trace view' },
      { keys: 'CodeMap: Generate Architecture Document', action: 'Write an architecture document for the workspace' },
      { keys: 'CodeMap: Update Architecture Document', action: 'Refresh an existing architecture document' },
      { keys: 'CodeMap: Copy Agent Context', action: 'Copy a project summary for AI agents' },
      { keys: 'CodeMap: Start Runtime Trace Server', action: 'Start receiving runtime traces from your app' },
      { keys: 'CodeMap: Stop Runtime Trace Server', action: 'Stop the trace server' },
      { keys: 'CodeMap: Copy Runtime Trace Env Vars', action: 'Copy the env vars your app needs to send traces' },
      { keys: 'CodeMap: Clean Symbol Index', action: 'Same as Clean index' },
      { keys: 'CodeMap: Summarize', action: 'Summarize the active file in a panel on the right (also: right-click a file → Summarize)' },
    ],
  },
];

/** Shown under the lists (was the banner's "Static analysis only."). */
export const SHORTCUTS_FOOTNOTE = 'Static analysis: CodeMap reads your code, it never runs it (except opt-in runtime traces).';
