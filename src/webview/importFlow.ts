import { MarkerType, type EdgeMarker } from '@xyflow/react';

/** Hover label shows at most this many names, then "+N more". */
export const IMPORT_FLOW_MAX_NAMES = 6;

const FLOW_COLORS: Record<string, string> = {
  imports: '#9b59b6',
  dynamicImport: '#f1c40f',
};

export interface ImportFlowDecor {
  flow: boolean;
  className?: string;
  markerStart?: EdgeMarker;
  animated?: boolean;
  label?: string;
}

/**
 * Export → import flow on import edges. Graph edges run importer → imported
 * (the layout depends on that), so the flow is drawn instead of reversing the
 * edge: an arrowhead at the start (the importer) and dashes moving from the
 * exporting file toward it (`cm-edge-flow`, a reversed dash animation).
 * Names (what the importer takes) appear on hover, with or without the flow.
 */
export function importFlowDecor(
  kind: string,
  flowOn: boolean,
  names: string[] | undefined,
  hovered: boolean,
): ImportFlowDecor {
  const color = FLOW_COLORS[kind];
  if (!color) {
    return { flow: false };
  }
  const decor: ImportFlowDecor = { flow: flowOn };
  if (flowOn) {
    decor.className = 'cm-edge-flow';
    decor.markerStart = { type: MarkerType.ArrowClosed, color, width: 16, height: 16 };
    decor.animated = false;
  }
  if (hovered && names && names.length > 0) {
    const shown = names.slice(0, IMPORT_FLOW_MAX_NAMES).join(', ');
    const more = names.length - IMPORT_FLOW_MAX_NAMES;
    decor.label = more > 0 ? `${shown}, +${more} more` : shown;
  }
  return decor;
}
