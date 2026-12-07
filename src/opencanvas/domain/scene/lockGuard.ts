import { DocumentCommandError } from '../commands/commandError';
import type { SceneConnector, ScenePage } from '../document/types';
import { buildNodeStateMap } from './nodeState';
import { descendantIds } from './queries';

export type LockedEditObjectKind = 'node' | 'connector';

export type LockedEditReason =
  | 'object-lock'
  | 'layer-lock'
  | 'ancestor-lock'
  | 'connector-lock'
  | 'endpoint-lock';

/** A protected object in a proposed edit, with enough detail for the UI to name it and explain the source. */
export interface LockedEditBlock {
  readonly id: string;
  readonly kind: LockedEditObjectKind;
  readonly reason: LockedEditReason;
  /** The locked layer id, or the nearest locked ancestor/endpoint node id. */
  readonly sourceId?: string;
}

/** A command builder refused an edit because its selection touches protection. The document is untouched. */
export class LockedEditError extends DocumentCommandError {
  readonly blocked: readonly LockedEditBlock[];

  constructor(blocked: readonly LockedEditBlock[]) {
    super(`Locked edit refused: ${blocked.map((block) => `${block.kind}:${block.id}`).join(', ')}`);
    this.name = 'LockedEditError';
    this.blocked = blocked;
  }
}

function nodeLockBlock(page: ScenePage, nodeId: string, depth = 0): LockedEditBlock | null {
  const node = page.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) return null;

  if (node.content.sectionLocked === true) {
    return { id: node.id, kind: 'node', reason: 'object-lock' };
  }

  const layer = page.layers.find((candidate) => candidate.id === node.layerId);
  if (layer?.locked === true) {
    return { id: node.id, kind: 'node', reason: 'layer-lock', sourceId: layer.id };
  }

  if (node.parentId && depth < page.nodes.length) {
    const parent = nodeLockBlock(page, node.parentId, depth + 1);
    if (parent) {
      return {
        id: node.id,
        kind: 'node',
        reason: 'ancestor-lock',
        sourceId: parent.kind === 'node' && parent.reason === 'ancestor-lock' ? parent.sourceId ?? parent.id : parent.id,
      };
    }
  }

  return null;
}

export function connectorLockBlock(
  page: ScenePage,
  connector: SceneConnector,
  states: ReadonlyMap<string, { readonly locked: boolean }> = buildNodeStateMap(page),
): LockedEditBlock | null {
  if (connector.metadata.locked === true) {
    return { id: connector.id, kind: 'connector', reason: 'connector-lock' };
  }

  for (const endpoint of [connector.source, connector.target] as const) {
    const nodeId = endpoint.nodeId;
    if (nodeId && states.get(nodeId)?.locked) {
      return {
        id: connector.id,
        kind: 'connector',
        reason: 'endpoint-lock',
        sourceId: nodeId,
      };
    }
  }

  return null;
}

export interface DeleteSelectionPlan {
  /** Nodes the delete removes after expanding locked-container subtree closure. */
  readonly nodeIds: ReadonlySet<string>;
  /** Connectors explicitly selected plus every connector attached to a removed node. */
  readonly connectorIds: ReadonlySet<string>;
  readonly blocked: readonly LockedEditBlock[];
}

function attachedConnectorIds(page: ScenePage, nodeIds: ReadonlySet<string>): Set<string> {
  const attached = new Set<string>();
  for (const connector of page.connectors) {
    if (
      (connector.source.nodeId && nodeIds.has(connector.source.nodeId)) ||
      (connector.target.nodeId && nodeIds.has(connector.target.nodeId))
    ) {
      attached.add(connector.id);
    }
  }
  return attached;
}

/**
 * Plan the same closure `buildDeleteSelectionCommand` applies, then report every protected
 * target. A mixed selection is atomic: the caller must not delete only the unprotected ids.
 */
export function planDeleteSelection(
  page: ScenePage,
  requestedNodeIds: readonly string[],
  requestedConnectorIds: readonly string[],
): DeleteSelectionPlan {
  const nodeIds = new Set<string>([...requestedNodeIds, ...descendantIds(page, requestedNodeIds)]);
  const connectorIds = new Set<string>(requestedConnectorIds);
  for (const connectorId of attachedConnectorIds(page, nodeIds)) connectorIds.add(connectorId);

  const states = buildNodeStateMap(page);
  const blocked = new Map<string, LockedEditBlock>();
  const addBlock = (block: LockedEditBlock | null): void => {
    if (block) blocked.set(`${block.kind}:${block.id}`, block);
  };

  for (const node of page.nodes) {
    if (nodeIds.has(node.id)) addBlock(nodeLockBlock(page, node.id));
  }
  for (const connector of page.connectors) {
    if (connectorIds.has(connector.id)) addBlock(connectorLockBlock(page, connector, states));
  }

  return { nodeIds, connectorIds, blocked: [...blocked.values()] };
}

export function assertDeleteSelectionAllowed(
  page: ScenePage,
  requestedNodeIds: readonly string[],
  requestedConnectorIds: readonly string[],
): DeleteSelectionPlan {
  const plan = planDeleteSelection(page, requestedNodeIds, requestedConnectorIds);
  if (plan.blocked.length > 0) throw new LockedEditError(plan.blocked);
  return plan;
}

/** Reversing changes a relationship's endpoints, so a locked end or locked relation refuses it. */
export function assertConnectorReverseAllowed(page: ScenePage, connector: SceneConnector): void {
  const block = connectorLockBlock(page, connector);
  if (block) throw new LockedEditError([block]);
}
