import { memo, useEffect, useMemo, useRef } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react';
import {
  VAR_NODE_HEIGHT,
  VAR_NODE_WIDTH,
  type VariableFlowLayout,
  type VariableFlowLayoutNode,
} from '../../../shared/variableFlow';

interface VarNodeData extends Record<string, unknown> {
  node: VariableFlowLayoutNode;
  selected: boolean;
  onSelect: (node: VariableFlowLayoutNode) => void;
  onOpen: (node: VariableFlowLayoutNode) => void;
}

const ROLE_ICON: Record<VariableFlowLayoutNode['role'], string> = {
  declaration: '◆',
  site: 'ƒ',
  source: '⇣',
  route: '⇄',
};

function countsLabel(n: VariableFlowLayoutNode): string {
  const parts: string[] = [];
  if (n.counts.create) {parts.push(`C${n.counts.create}`);}
  if (n.counts.read) {parts.push(`R${n.counts.read}`);}
  if (n.counts.update) {parts.push(`U${n.counts.update}`);}
  if (n.counts.delete) {parts.push(`D${n.counts.delete}`);}
  return parts.join(' ');
}

function nodeTitle(n: VariableFlowLayoutNode): string {
  const where = n.relativePath ? `${n.relativePath}${n.line !== undefined ? `:${n.line}` : ''}` : '';
  const lines = [n.name, where, n.alias ? `as ${n.alias}` : ''];
  for (const a of n.accesses.slice(0, 8)) {
    lines.push(`${a.kind}${a.path ? ` ${a.path}` : ''} · ${a.line}: ${a.text}`);
  }
  if (n.accesses.length > 8) {
    lines.push(`… ${n.accesses.length - 8} more`);
  }
  return lines.filter(Boolean).join('\n');
}

const VarNode = memo(function VarNode({ data }: NodeProps<Node<VarNodeData>>) {
  const n = data.node;
  return (
    <div
      className={`cm-var-node cm-var-role-${n.role} cm-var-kind-${n.summary}${data.selected ? ' cm-var-selected' : ''}`}
      title={nodeTitle(n)}
      data-testid={`var-node-${n.name}`}
      onClick={() => data.onSelect(n)}
    >
      <Handle type="target" position={Position.Left} id="in" isConnectable={false} />
      <Handle type="source" position={Position.Left} id="back-out" isConnectable={false} />
      <Handle type="target" position={Position.Right} id="back-in" isConnectable={false} />
      <span className="cm-node-icon" aria-hidden>
        {ROLE_ICON[n.role]}
      </span>
      <span className="cm-flow-text">
        <span className="cm-flow-name">{n.name}</span>
        <span className="cm-flow-sub">
          {n.relativePath ? n.relativePath.split('/').pop() : ''}
          {n.line !== undefined ? `:${n.line}` : ''}
          {n.alias && n.role === 'site' ? ` · ${n.alias}` : ''}
        </span>
      </span>
      {n.role === 'site' || n.role === 'declaration' ? (
        <span className="cm-var-counts" aria-label={`${n.accesses.length} accesses`}>
          {countsLabel(n)}
        </span>
      ) : null}
      {n.filePath ? (
        <button
          type="button"
          className="cm-flow-open nodrag"
          aria-label={`Open ${n.name} in editor`}
          title="Open in editor"
          onClick={(e) => {
            e.stopPropagation();
            data.onOpen(n);
          }}
        >
          ↗
        </button>
      ) : null}
      <Handle type="source" position={Position.Right} id="out" isConnectable={false} />
    </div>
  );
});

const nodeTypes: NodeTypes = { varNode: VarNode };

interface Props {
  layout: VariableFlowLayout;
  /** Changes when the traced variable changes; refits the view. */
  rootKey: string;
  selectedId?: string;
  onSelect: (node: VariableFlowLayoutNode) => void;
  onOpen: (node: VariableFlowLayoutNode) => void;
}

function VariableFlowGraphInner({ layout, rootKey, selectedId, onSelect, onOpen }: Props) {
  const { fitView } = useReactFlow();

  const nodes = useMemo<Node<VarNodeData>[]>(
    () =>
      layout.nodes.map((n) => ({
        id: n.id,
        type: 'varNode',
        position: { x: n.x, y: n.y },
        data: { node: n, selected: n.id === selectedId, onSelect, onOpen },
        draggable: false,
        connectable: false,
        width: VAR_NODE_WIDTH,
        height: VAR_NODE_HEIGHT,
      })),
    [layout, selectedId, onSelect, onOpen],
  );

  const edges = useMemo<Edge[]>(
    () =>
      layout.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        // Values flowing in from a source / route run right to left.
        sourceHandle: e.backward ? 'back-out' : 'out',
        targetHandle: e.backward ? 'back-in' : 'in',
        type: 'smoothstep',
        label: e.label,
        pathOptions: { offset: 8, borderRadius: 6 },
        className: `cm-var-edge cm-var-edge-${e.kind}${e.maybe ? ' cm-var-edge-maybe' : ''}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        selectable: false,
      })),
    [layout],
  );

  const fittedFor = useRef<string | null>(null);
  const hasNodes = nodes.length > 0;
  useEffect(() => {
    if (!hasNodes || fittedFor.current === rootKey) {
      return;
    }
    const id = requestAnimationFrame(() => {
      fittedFor.current = rootKey;
      void fitView({ padding: 0.12, maxZoom: 1.1, duration: 200 });
    });
    return () => cancelAnimationFrame(id);
  }, [hasNodes, rootKey, fitView]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      nodesConnectable={false}
      nodesDraggable={false}
      minZoom={0.05}
      maxZoom={2}
      proOptions={{ hideAttribution: true }}
    >
      <Background gap={16} size={1} />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}

export function VariableFlowGraph(props: Props) {
  return (
    <ReactFlowProvider>
      <VariableFlowGraphInner {...props} />
    </ReactFlowProvider>
  );
}
