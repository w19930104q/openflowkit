import type { BatchDocumentCommand, DocumentCommand } from './types';
import type { SceneNode, ScenePage } from '../document/types';
import { createBounds2d, unionBounds } from '../geometry/bounds';
import { nodeWorldBounds } from '../scene/worldGeometry';
import { transformToMatrix } from '../geometry/transform';
import { applyMatrixToPoint, multiplyMatrices, transformBounds } from '../geometry/matrix';
import { isContainerNodeKind } from '../nodes/containerNodePresentation';

const GROUP_PADDING = 16;

/** Selected ids whose ancestors are not selected. */
function selectedRootIds(page: ScenePage, nodeIds: readonly string[]): string[] {
  const selected = new Set(nodeIds);
  const byId = new Map(page.nodes.map((node) => [node.id, node]));
  return nodeIds.filter((id) => {
    let parentId = byId.get(id)?.parentId ?? null;
    while (parentId) {
      if (selected.has(parentId)) return false;
      parentId = byId.get(parentId)?.parentId ?? null;
    }
    return byId.has(id);
  });
}

export type WrapSelectionReason = 'too-few' | 'mixed-parents' | 'missing-parent' | 'parent-not-container';

export type WrapSelectionResolution =
  | { readonly status: 'ready'; readonly parentId: string | null; readonly roots: readonly SceneNode[] }
  | { readonly status: 'refused'; readonly reason: WrapSelectionReason };

/**
 * A wrap is one sibling operation: the selected roots must share their direct
 * parent. Selecting an ancestor together with its descendants resolves to the
 * ancestor root, as marquee/⌘A grouping always did.
 */
export function resolveWrapSelection(
  page: ScenePage,
  nodeIds: readonly string[],
  kind: WrapKind,
): WrapSelectionResolution {
  const byId = new Map(page.nodes.map((node) => [node.id, node]));
  const roots = selectedRootIds(page, nodeIds)
    .map((id) => byId.get(id))
    .filter((node): node is SceneNode => Boolean(node));
  if (roots.length < (kind === 'group' ? 2 : 1)) return { status: 'refused', reason: 'too-few' };
  const parentIds = new Set(roots.map((node) => node.parentId));
  if (parentIds.size !== 1) return { status: 'refused', reason: 'mixed-parents' };
  const parentId = [...parentIds][0] ?? null;
  if (parentId !== null) {
    const parent = byId.get(parentId);
    if (!parent) return { status: 'refused', reason: 'missing-parent' };
    if (!isContainerNodeKind(parent.kind)) return { status: 'refused', reason: 'parent-not-container' };
  }
  return { status: 'ready', parentId, roots };
}

export type WrapKind = 'group' | 'section';

// Sections keep room for their title chip; groups hug their members.
const WRAP_PADDING: Record<WrapKind, { top: number; side: number; bottom: number }> = {
  group: { top: GROUP_PADDING, side: GROUP_PADDING, bottom: GROUP_PADDING },
  section: { top: 56, side: 24, bottom: 24 },
};

/**
 * ⌘G / ⌘⌥G: wrap the selected top-level nodes in a container sized to their
 * union + padding. A group is invisible (its selection frame is its only
 * chrome); a section draws a titled boundary. Children keep their world
 * position by moving into the container's frame. The union is measured in the
 * shared parent's coordinate frame, so the same command wraps page roots or
 * siblings inside an existing group, section or frame. One batch, one undo.
 */
export function buildWrapCommand(page: ScenePage, nodeIds: readonly string[], id: string, kind: WrapKind): DocumentCommand | null {
  const resolution = resolveWrapSelection(page, nodeIds, kind);
  if (resolution.status !== 'ready') return null;
  const { parentId, roots: nodes } = resolution;
  if (page.nodes.some((node) => node.id === id)) throw new RangeError(`Node "${id}" already exists.`);
  // A root's own transform maps its local rectangle into its direct parent's
  // frame. This stays correct when the node itself is rotated.
  const boxes = nodes.map((node) =>
    transformBounds(transformToMatrix(node.transform), createBounds2d(0, 0, node.size.width, node.size.height)));
  const union = boxes.slice(1).reduce(unionBounds, boxes[0]);
  const pad = WRAP_PADDING[kind];
  const origin = { x: union.x - pad.side, y: union.y - pad.top };
  const label = kind === 'group' ? 'Group' : 'Wrap in section';
  const container: SceneNode = {
    id, kind, parentId,
    layerId: nodes[0].layerId,
    zIndex: Math.min(...nodes.map((node) => node.zIndex)),
    transform: { translation: origin, rotationRadians: 0, scale: { x: 1, y: 1 } },
    size: { width: union.width + pad.side * 2, height: union.height + pad.top + pad.bottom },
    content: { label: kind === 'group' ? '' : 'Section' },
    appearance: {},
    ports: [], metadata: {}, extensions: {},
  };
  const commands: DocumentCommand[] = [
    { kind: 'insert-node', id: `${kind}:${id}`, label, pageId: page.id, index: page.nodes.length, node: container },
    ...nodes.map((node) => ({
      kind: 'set-node' as const, id: `${kind}-child:${node.id}`, label, pageId: page.id, before: node,
      after: {
        ...node, parentId: id,
        transform: { ...node.transform, translation: {
          x: node.transform.translation.x - origin.x, y: node.transform.translation.y - origin.y,
        } },
      },
    })),
  ];
  return { kind: 'batch', id: `${kind}:${id}`, label, commands };
}

/**
 * A ⌘G group hugs its members (Figma): when members are edited (`before` → `after`, parallel), each group they sit
 * directly in is re-fitted to them plus padding, and every member shifts by the same amount so nothing moves on the
 * canvas. Returns the pairs to write: the edited ones, then each group and its other members that changed.
 * ponytail: one level — a group inside a group is not re-fitted in turn.
 */
export function refitGroups(
  page: ScenePage, before: readonly SceneNode[], after: readonly SceneNode[],
): { readonly before: readonly SceneNode[]; readonly after: readonly SceneNode[] } {
  const edited = new Map(after.map((node) => [node.id, node]));
  const byId = new Map(page.nodes.map((node) => [node.id, node]));
  const groups = [...new Set(after.flatMap((node) => {
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    return parent?.kind === 'group' && !edited.has(parent.id) ? [parent] : [];
  }))];
  const pairs = { before: [...before], after: [...after] };
  for (const group of groups) {
    const members = page.nodes.filter((node) => node.parentId === group.id).map((node) => edited.get(node.id) ?? node);
    const boxes = members.map((node) => nodeWorldBounds(node, transformToMatrix(node.transform)));
    const union = boxes.slice(1).reduce(unionBounds, boxes[0]!);
    const shift = { x: union.x - GROUP_PADDING, y: union.y - GROUP_PADDING };
    const size = { width: union.width + GROUP_PADDING * 2, height: union.height + GROUP_PADDING * 2 };
    if (shift.x === 0 && shift.y === 0 && size.width === group.size.width && size.height === group.size.height) continue;
    pairs.before.push(group);
    pairs.after.push({
      ...group, size,
      transform: { ...group.transform, translation: applyMatrixToPoint(transformToMatrix(group.transform), shift) },
    });
    for (const member of members) {
      const moved = { ...member, transform: { ...member.transform, translation: {
        x: member.transform.translation.x - shift.x, y: member.transform.translation.y - shift.y,
      } } };
      const at = pairs.after.findIndex((node) => node.id === member.id);
      if (at >= 0) pairs.after[at] = moved;
      else { pairs.before.push(byId.get(member.id)!); pairs.after.push(moved); }
    }
  }
  return pairs;
}

export function buildGroupCommand(page: ScenePage, nodeIds: readonly string[], groupId: string): DocumentCommand | null {
  return buildWrapCommand(page, nodeIds, groupId, 'group');
}

/**
 * ⌘⇧G: dissolve the selected outer groups or sections. Their direct children
 * return to the dissolved container's parent, with the container's transform
 * baked into their local matrix so nested and rotated groups keep geometry.
 * Selected ancestor/descendant containers dissolve only the outermost selection.
 */
export function buildUngroupCommand(page: ScenePage, nodeIds: readonly string[]): BatchDocumentCommand | null {
  const byId = new Map(page.nodes.map((node) => [node.id, node]));
  const selectedContainers = page.nodes.filter((node) =>
    nodeIds.includes(node.id) && isContainerNodeKind(node.kind));
  const selectedIds = new Set(selectedContainers.map((node) => node.id));
  const groups = selectedContainers.filter((group) => {
    let parentId = group.parentId;
    while (parentId) {
      if (selectedIds.has(parentId)) return false;
      parentId = byId.get(parentId)?.parentId ?? null;
    }
    return true;
  });
  if (groups.length === 0) return null;
  // Children first, then the groups from the highest index down, so each recorded index still holds.
  const commands: DocumentCommand[] = groups.flatMap((group) => page.nodes.filter((node) => node.parentId === group.id).map((child) => ({
    kind: 'set-node' as const, id: `ungroup-child:${child.id}`, label: 'Ungroup', pageId: page.id, before: child,
    after: {
      ...child,
      parentId: group.parentId,
      transform: releaseTransformFromContainer(group, child),
    },
  })));
  for (const group of [...groups].reverse()) {
    commands.push({
      kind: 'remove-node', id: `ungroup:${group.id}`, label: 'Ungroup', pageId: page.id,
      index: page.nodes.indexOf(group), node: group,
    });
  }
  return { kind: 'batch', id: 'ungroup', label: 'Ungroup', commands };
}

function releaseTransformFromContainer(group: SceneNode, child: SceneNode): SceneNode['transform'] {
  const composed = multiplyMatrices(transformToMatrix(group.transform), transformToMatrix(child.transform));
  return {
    ...child.transform,
    translation: { x: composed.tx, y: composed.ty },
    rotationRadians: child.transform.rotationRadians + group.transform.rotationRadians,
  };
}

/** Section setting: draw the title chip or not. Groups have no header to toggle. */
export function buildSetHeaderCommand(page: ScenePage, nodeIds: readonly string[], show: boolean): DocumentCommand | null {
  const commands: DocumentCommand[] = page.nodes
    .filter((node) => nodeIds.includes(node.id) && node.kind !== 'group' && (node.content.showHeader !== false) !== show)
    .map((before) => ({
      kind: 'set-node' as const, id: `header:${before.id}`, label: show ? 'Show header' : 'Hide header', pageId: page.id, before,
      after: { ...before, content: { ...before.content, showHeader: show } },
    }));
  return commands.length ? { kind: 'batch', id: 'set-header', label: commands[0].label, commands } : null;
}
