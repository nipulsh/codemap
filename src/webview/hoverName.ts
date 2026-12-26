import type { GraphNode } from '../../shared/graph';

/** Workspace-relative path of a node, from metadata or its filePath. */
function relPath(node: GraphNode, workspaceRoot: string | undefined): string | undefined {
  const fromMeta = node.metadata?.relativePath;
  if (typeof fromMeta === 'string' && fromMeta) {
    return fromMeta;
  }
  if (!node.filePath) {
    return undefined;
  }
  const file = node.filePath.replace(/\\/g, '/');
  const root = workspaceRoot?.replace(/\\/g, '/').replace(/\/$/, '');
  if (root && file.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return file.slice(root.length + 1);
  }
  return file;
}

/**
 * Full name of a hovered node for the toolbar: files and folders by their
 * workspace path, symbols as `path › name :line`, everything else by label.
 */
export function hoverName(node: GraphNode, workspaceRoot: string | undefined): string {
  const path = relPath(node, workspaceRoot);
  switch (node.kind) {
    case 'Workspace':
    case 'Route':
      return node.label;
    case 'File':
      return path ?? node.label;
    case 'Folder':
      return path ? `${path}/` : node.label;
    default: {
      const where = node.line !== undefined ? ` :${node.line}` : '';
      return path ? `${path} › ${node.label}${where}` : `${node.label}${where}`;
    }
  }
}
