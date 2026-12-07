import { createBounds2d } from '../geometry/bounds';
import { applyMatrixToPoint, invertMatrix, multiplyMatrices, transformBounds } from '../geometry/matrix';
import { transformToMatrix } from '../geometry/transform';
import type { Bounds2d, Matrix2d, Point2d } from '../geometry/types';
import type { SceneNode, ScenePage } from '../document/types';

export function buildNodeWorldMatrices(page: ScenePage): ReadonlyMap<string, Matrix2d> {
  const nodesById = new Map(page.nodes.map((node) => [node.id, node]));
  const matrices = new Map<string, Matrix2d>();

  function resolve(node: SceneNode): Matrix2d {
    const cached = matrices.get(node.id);
    if (cached) return cached;
    const local = transformToMatrix(node.transform);
    const parent = node.parentId === null ? undefined : nodesById.get(node.parentId);
    const world = parent ? multiplyMatrices(resolve(parent), local) : local;
    matrices.set(node.id, world);
    return world;
  }

  for (const node of page.nodes) resolve(node);
  return matrices;
}

export function nodeWorldBounds(node: SceneNode, worldMatrix: Matrix2d): Bounds2d {
  return transformBounds(worldMatrix, createBounds2d(0, 0, node.size.width, node.size.height));
}

export function nodeWorldCenter(node: SceneNode, worldMatrix: Matrix2d): Point2d {
  return applyMatrixToPoint(worldMatrix, { x: node.size.width / 2, y: node.size.height / 2 });
}

/**
 * The parent-local translation that puts `rotationRadians` around the same
 * world centre. Reparenting and nested containers make the old "subtract the
 * rotated local offset from the world centre" formula wrong: the translation
 * is expressed in the direct parent's coordinate frame.
 */
export function nodeTranslationForWorldCenter(
  node: SceneNode,
  matrices: ReadonlyMap<string, Matrix2d>,
  rotationRadians: number,
  worldCenter: Point2d,
): Point2d {
  const parentMatrix = node.parentId ? matrices.get(node.parentId) : undefined;
  const parentInverse = parentMatrix ? invertMatrix(parentMatrix) : null;
  const centerInParent = parentInverse
    ? applyMatrixToPoint(parentInverse, worldCenter)
    : worldCenter;
  const linear = transformToMatrix({
    translation: { x: 0, y: 0 },
    rotationRadians,
    scale: node.transform.scale,
  });
  const localCenter = {
    x: (node.size.width * node.transform.scale.x) / 2,
    y: (node.size.height * node.transform.scale.y) / 2,
  };
  const rotatedCenterOffset = applyMatrixToPoint(linear, localCenter);
  return {
    x: centerInParent.x - rotatedCenterOffset.x,
    y: centerInParent.y - rotatedCenterOffset.y,
  };
}
