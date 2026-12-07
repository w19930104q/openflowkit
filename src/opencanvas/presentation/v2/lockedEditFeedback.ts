import type { ToastItem } from '../design-system';
import type { ScenePage } from '../../domain/document/types';
import type { LockedEditBlock } from '../../domain/scene/lockGuard';
import { layerConnectorName, layerNodeName } from './v2LayerNames';

const MAX_NAMES = 3;

export function lockedBlockDisplayName(page: ScenePage, block: LockedEditBlock): string {
  if (block.kind === 'node') {
    const node = page.nodes.find((candidate) => candidate.id === block.id);
    return node ? layerNodeName(node) : block.id;
  }
  const connector = page.connectors.find((candidate) => candidate.id === block.id);
  if (!connector) return block.id;
  const nodesById = new Map(page.nodes.map((node) => [node.id, node]));
  return layerConnectorName(connector, nodesById);
}

/** One persistent, named rejection for delete/reverse paths; the live region announces the same text. */
export function lockedEditToast(page: ScenePage, blocked: readonly LockedEditBlock[]): ToastItem {
  const names = blocked.map((block) => lockedBlockDisplayName(page, block));
  const visibleNames = names.slice(0, MAX_NAMES);
  const detail = names.length > MAX_NAMES
    ? `${visibleNames.join(', ')} and ${names.length - MAX_NAMES} more`
    : visibleNames.join(', ');
  const singular = blocked.length === 1;
  return {
    id: 'locked-edit-blocked',
    tone: 'danger',
    title: singular ? 'Locked object is protected' : 'Locked objects are protected',
    description: `${detail} ${singular ? 'is' : 'are'} locked. Unlock the protected object in Layers, then try again.`,
  };
}
