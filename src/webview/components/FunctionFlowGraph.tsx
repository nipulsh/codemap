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
  FLOW_NODE_HEIGHT,
  FLOW_NODE_WIDTH,
  flowNodeLabel,
  type FunctionFlowLayout,
  type FunctionFlowNode,
} from '../../../shared/functionFlow';

interface FlowNodeData extends Record<string, unknown> {
  node: FunctionFlowNode;
  onToggle: (node: FunctionFlowNode) => void;
  onOpen: (node: FunctionFlowNode) => void;
}

const CATEGORY_BADGE: Record<FunctionFlowNode['category'], string | null> = {
  flow: null,
  utility: 'util',
  external: 'lib',
};

function nodeTitle(n: FunctionFlowNode): string {
  const where = `${n.relativePath}${n.line !== undefined ? `:${n.line}` : ''}`;
  if (n.cycle) {
    return `${n.name} — recursion back to a caller already on this path`;
  }
  if (n.category === 'external') {
    const from = n.module ? ` from '${n.module}'` : '';
    return `${flowNodeLabel(n)}${from} — library (used at ${where})`;
  }
  return `${n.name}\n${where}\nClick to trace the flow from this function`;
}

const FlowFunctionNode = memo(function FlowFunctionNode({
  data,
}: NodeProps<Node<FlowNodeData>>) {
  const n = data.node;
  const badge = n.cycle ? '↻' : CATEGORY_BADGE[n.category];
  return (
    <div
      className={`cm-flow-node cm-flow-${n.role} cm-flow-cat-${n.category}${n.cycle ? ' cm-flow-cycle' : ''}`}
      title={nodeTitle(n)}
      data-testid={`flow-node-${n.name}`}
    >
      <Handle type="target" position={Position.Left} id="in" isConnectable={false} />
      <span className="cm-node-icon" aria-hidden>
        ƒ
      </span>
      <span className="cm-flow-text">
        <span className="cm-flow-name">{flowNodeLabel(n)}</span>
        <span className="cm-flow-sub">
          {n.category === 'external' && n.module ? (
            n.module
          ) : (
            <>
              {n.relativePath.split('/').pop()}
              {n.line !== undefined ? `:${n.line}` : ''}
            </>
          )}
        </span>
      </span>
      {badge ? <span className="cm-flow-badge">{badge}</span> : null}
      {n.expandable ? (
        <button
          type="button"
          className="cm-flow-toggle nodrag"
          aria-expanded={n.expanded}
          aria-label={n.expanded ? `Collapse ${n.name}` : `Expand ${n.childCount} calls of ${n.name}`}
          title={n.expanded ? 'Collapse' : `Show ${n.childCount} call${n.childCount === 1 ? '' : 's'}`}
          onClick={(e) => {
            e.stopPropagation();
            data.onToggle(n);
          }}
        >
          {n.expanded ? '−' : `+${n.childCount}`}
        </button>
      ) : null}
      <button
        type="button"
        className="cm-flow-open nodrag"
        aria-label={`Open ${n.name} in editor`}
        title={n.category === 'external' ? 'Open call site' : 'Open in editor'}
        onClick={(e) => {
          e.stopPropagation();
          data.onOpen(n);
        }}
      >
        ↗
      </button>
      <Handle type="source" position={Position.Right} id="next" isConnectable={false} />
      <Handle
        type="source"
        position={Position.Bottom}
        id="uses"
        isConnectable={false}
        style={{ left: BRANCH_RAIL_X }}
      />
    </div>
  );
});

const nodeTypes: NodeTypes = { flowFn: FlowFunctionNode };

/** x of the bottom ("uses") handle; must sit left of FLOW_BRANCH_INDENT. */
const BRANCH_RAIL_X = 12;

interface Props {
  layout: FunctionFlowLayout;
  /** Changes when the root function changes; refits the view. */
  rootKey: string;
  onToggle: (node: FunctionFlowNode) => void;
  onOpen: (node: FunctionFlowNode) => void;
}

function FunctionFlowGraphInner({ layout, rootKey, onToggle, onOpen }: Props) {
  const { fitView } = useReactFlow();

  const nodes = useMemo<Node<FlowNodeData>[]>(
    () =>
      layout.nodes.map((n) => ({
        id: n.id,
        type: 'flowFn',
        position: { x: n.x, y: n.y },
        data: { node: n, onToggle, onOpen },
        draggable: false,
        connectable: false,
        // Fixed size: React Flow knows the bounds without measuring, so
        // fitView works in controlled mode (no onNodesChange here).
        width: FLOW_NODE_WIDTH,
        height: FLOW_NODE_HEIGHT,
      })),
    [layout, onToggle, onOpen],
  );

  const edges = useMemo<Edge[]>(
    () =>
      layout.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: e.kind === 'next' ? 'next' : 'uses',
        targetHandle: 'in',
        type: 'smoothstep',
        pathOptions: { offset: 6, borderRadius: 6 },
        className: `cm-flow-edge cm-flow-edge-${e.kind}${e.cycle ? ' cm-flow-edge-cycle' : ''}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        selectable: false,
      })),
    [layout],
  );

  // Fit once per root. Node sizes are fixed, so the bounds are known as soon
  // as React Flow's store has the nodes (its effects run before ours).
  const fittedFor = useRef<string | null>(null);
  const hasNodes = nodes.length > 0;
  useEffect(() => {
    if (!hasNodes || fittedFor.current === rootKey) {
      return;
    }
    // Mark as fitted only once the frame runs: a re-render in between cancels
    // the frame, and the next effect run must try again.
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

export function FunctionFlowGraph(props: Props) {
  return (
    <ReactFlowProvider>
      <FunctionFlowGraphInner {...props} />
    </ReactFlowProvider>
  );
}
