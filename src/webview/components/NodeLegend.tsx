import { NODE_LEGEND } from '../nodeLegend';

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** Toolbar key: what each block colour in the architecture graph means. */
export function NodeLegend() {
  return (
    <div className="cm-node-legend" role="list" aria-label="Node colour legend">
      {NODE_LEGEND.map((entry) => (
        <span
          key={entry.kind}
          role="listitem"
          className="cm-node-legend-item"
          title={`${capitalize(entry.color)}: ${entry.description}`}
        >
          <span className={`cm-node-swatch ${entry.className}`} aria-hidden>
            {entry.icon}
          </span>
          <span className="cm-node-legend-label">{entry.label}</span>
        </span>
      ))}
    </div>
  );
}
