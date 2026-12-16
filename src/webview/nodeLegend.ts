import type { NodeKind } from '../../shared/graph';

/** Letter shown inside each graph node; also shown in the legend. */
export const NODE_ICONS: Record<NodeKind, string> = {
  Workspace: 'W',
  Folder: 'D',
  File: 'F',
  Function: 'ƒ',
  Class: 'C',
  Interface: 'I',
  Enum: 'E',
  Component: 'R',
  Route: '⇢',
};

export type ColorFamily =
  | 'gray'
  | 'red'
  | 'brown'
  | 'yellow'
  | 'green'
  | 'teal'
  | 'blue'
  | 'purple';

export interface NodeLegendEntry {
  kind: Exclude<NodeKind, 'Route'>;
  label: string;
  /** Same class the graph node uses, so the swatch is always the real colour. */
  className: string;
  icon: string;
  /** Plain colour word for the tooltip; tests check it against styles.css. */
  color: ColorFamily;
  description: string;
}

/**
 * What each block colour in the architecture graph means. Route nodes are
 * left out: they only appear in Route Trace, which has its own legend.
 */
export const NODE_LEGEND: readonly NodeLegendEntry[] = [
  {
    kind: 'Workspace',
    label: 'Workspace',
    className: 'cm-workspace',
    icon: NODE_ICONS.Workspace,
    color: 'gray',
    description: 'the open project root',
  },
  {
    kind: 'Folder',
    label: 'Folder',
    className: 'cm-folder',
    icon: NODE_ICONS.Folder,
    color: 'blue',
    description: 'a directory; double-click to list what is inside',
  },
  {
    kind: 'File',
    label: 'File',
    className: 'cm-file',
    icon: NODE_ICONS.File,
    color: 'green',
    description: 'a source file; double-click to list its functions, Ctrl+double-click to open it',
  },
  {
    kind: 'Function',
    label: 'Function',
    className: 'cm-function',
    icon: NODE_ICONS.Function,
    color: 'blue',
    description: 'a function; double-click to show the functions it calls',
  },
  {
    kind: 'Component',
    label: 'Component',
    className: 'cm-component',
    icon: NODE_ICONS.Component,
    color: 'teal',
    description: 'a React component; double-click to show what it calls',
  },
  {
    kind: 'Class',
    label: 'Class',
    className: 'cm-class',
    icon: NODE_ICONS.Class,
    color: 'purple',
    description: 'a class declared in a file',
  },
  {
    kind: 'Interface',
    label: 'Interface',
    className: 'cm-interface',
    icon: NODE_ICONS.Interface,
    color: 'green',
    description: 'a TypeScript interface (grey-green)',
  },
  {
    kind: 'Enum',
    label: 'Enum',
    className: 'cm-enum',
    icon: NODE_ICONS.Enum,
    color: 'brown',
    description: 'a TypeScript enum',
  },
];

/**
 * Name the colour family of a #rrggbb value by HSL hue. Low saturation
 * (< 0.17) counts as gray. Used by tests to keep legend words honest.
 */
export function colorFamilyOfHex(hex: string): ColorFamily {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) {
    throw new Error(`Not a #rrggbb colour: ${hex}`);
  }
  const [r, g, b] = [m[1]!, m[2]!, m[3]!].map((h) => parseInt(h, 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  const lightness = (max + min) / 2;
  const saturation = chroma === 0 ? 0 : chroma / (1 - Math.abs(2 * lightness - 1));
  if (saturation < 0.17) {
    return 'gray';
  }
  let hue: number;
  if (max === r) {
    hue = 60 * (((g - b) / chroma) % 6);
  } else if (max === g) {
    hue = 60 * ((b - r) / chroma + 2);
  } else {
    hue = 60 * ((r - g) / chroma + 4);
  }
  if (hue < 0) {
    hue += 360;
  }
  if (hue < 20 || hue >= 330) {
    return 'red';
  }
  if (hue < 50) {
    return 'brown';
  }
  if (hue < 75) {
    return 'yellow';
  }
  if (hue < 170) {
    return 'green';
  }
  if (hue < 195) {
    return 'teal';
  }
  if (hue < 255) {
    return 'blue';
  }
  return 'purple';
}
