import { describe, expect, it } from 'vitest';
import { createTestDocument, createTestNode } from '../../testing/builders/documentBuilder';
import { applyDocumentCommand } from './execute';
import { createEmptyV2Document } from '../../presentation/v2/v2Document';
import {
  buildAlignCommand, buildDistributeCommand, buildFlipCommand, buildSetTransformCommand, buildStepOrderCommand,
} from './arrangeNodes';
import type { ScenePage } from '../document/types';
import { buildNodeWorldMatrices, nodeWorldCenter } from '../scene/worldGeometry';

function page(): ScenePage {
  return createTestDocument({ nodes: [
    createTestNode('a', { transform: { translation: { x: 0, y: 0 }, rotationRadians: 0, scale: { x: 1, y: 1 } }, size: { width: 100, height: 50 }, zIndex: 0 }),
    createTestNode('b', { transform: { translation: { x: 300, y: 40 }, rotationRadians: 0, scale: { x: 1, y: 1 } }, size: { width: 100, height: 50 }, zIndex: 1 }),
    createTestNode('c', { transform: { translation: { x: 500, y: 80 }, rotationRadians: 0, scale: { x: 1, y: 1 } }, size: { width: 100, height: 50 }, zIndex: 2 }),
  ] }).pages[0];
}

function run(p: ScenePage, command: ReturnType<typeof buildAlignCommand>): ScenePage {
  return applyDocumentCommand({ ...createEmptyV2Document('d'), pages: [p] }, command!).document.pages[0];
}
const at = (p: ScenePage, id: string) => p.nodes.find((n) => n.id === id)!.transform.translation;

describe('arrange commands', () => {
  it('aligns and distributes as one batch; no-ops return null', () => {
    const aligned = run(page(), buildAlignCommand(page(), ['a', 'b', 'c'], 'top'));
    expect([at(aligned, 'a').y, at(aligned, 'b').y, at(aligned, 'c').y]).toEqual([0, 0, 0]);
    expect(buildAlignCommand(aligned, ['a', 'b', 'c'], 'top')).toBeNull();
    expect(buildAlignCommand(page(), ['a'], 'top')).toBeNull();
    const spread = run(page(), buildDistributeCommand(page(), ['a', 'b', 'c'], 'horizontal'));
    expect(at(spread, 'b').x).toBe(250);
    expect(buildDistributeCommand(page(), ['a', 'b'], 'horizontal')).toBeNull();
  });

  it('flips positions about the selection centre and negates rotation', () => {
    const p = page();
    const flipped = run(p, buildFlipCommand(p, ['a', 'c'], 'horizontal'));
    expect(at(flipped, 'a').x).toBe(500);
    expect(at(flipped, 'c').x).toBe(0);
    expect(buildFlipCommand(p, ['a'], 'horizontal')).toBeNull();
  });

  it('sets absolute transform fields, clamped to 1px', () => {
    const p = run(page(), buildSetTransformCommand(page(), 'a', { x: 10, width: 0, rotation: 90 }));
    const a = p.nodes.find((n) => n.id === 'a')!;
    expect(a.transform.translation).toEqual({ x: 10, y: 0 });
    expect(a.size.width).toBe(1);
    expect(a.transform.rotationRadians).toBeCloseTo(Math.PI / 2);
    expect(buildSetTransformCommand(p, 'a', {})).toBeNull();
  });

  it('rotates a nested member through the position panel without moving its world centre', () => {
    const outer = createTestNode('outer', {
      kind: 'group',
      transform: { translation: { x: 120, y: 90 }, rotationRadians: 0, scale: { x: 1, y: 1 } },
      size: { width: 420, height: 260 },
      zIndex: 0,
    });
    const a = createTestNode('a', {
      parentId: 'outer',
      transform: { translation: { x: 24, y: 32 }, rotationRadians: 0, scale: { x: 1, y: 1 } },
      size: { width: 120, height: 60 },
      zIndex: 1,
    });
    const p = createTestDocument({ nodes: [outer, a] }).pages[0];
    const beforeMatrices = buildNodeWorldMatrices(p);
    const beforeCenter = nodeWorldCenter(a, beforeMatrices.get('a')!);

    const command = buildSetTransformCommand(p, 'a', { rotation: 90 })!;
    const applied = applyDocumentCommand({ ...createEmptyV2Document('d'), pages: [p] }, command);
    const next = applied.document.pages[0].nodes.find((node) => node.id === 'a')!;
    const nextMatrices = buildNodeWorldMatrices(applied.document.pages[0]);
    const nextCenter = nodeWorldCenter(next, nextMatrices.get('a')!);

    expect(next.transform.rotationRadians).toBeCloseTo(Math.PI / 2, 10);
    expect(nextCenter.x).toBeCloseTo(beforeCenter.x, 8);
    expect(nextCenter.y).toBeCloseTo(beforeCenter.y, 8);
    // The position command also refits the direct group and shifts its other
    // member frame; the edited node's centre still stays at the old world point.
    expect(next.transform.translation).toEqual({ x: 76, y: 16 });
    const refitOuter = applied.document.pages[0].nodes.find((node) => node.id === 'outer')!;
    expect(refitOuter.size.height).toBe(152);
    expect(refitOuter.size.width).toBeCloseTo(92, 10);
  });

  it('steps z-order by one, moving a contiguous block together', () => {
    const forward = run(page(), buildStepOrderCommand(page(), ['a'], 'forward'));
    expect(forward.nodes.map((n) => [n.id, n.zIndex])).toEqual([['a', 1], ['b', 0], ['c', 2]]);
    const block = run(page(), buildStepOrderCommand(page(), ['a', 'b'], 'forward'));
    expect(block.nodes.map((n) => [n.id, n.zIndex])).toEqual([['a', 1], ['b', 2], ['c', 0]]);
    expect(buildStepOrderCommand(page(), ['c'], 'forward')).toBeNull();
    const back = run(page(), buildStepOrderCommand(page(), ['c'], 'backward'));
    expect(back.nodes.map((n) => [n.id, n.zIndex])).toEqual([['a', 0], ['b', 2], ['c', 1]]);
  });

  it('steps a frame past the next frame, not past a shape it paints under anyway (Bring forward looked broken)', () => {
    const frame = (id: string, zIndex: number) => createTestNode(id, { kind: 'frame', zIndex });
    const p = createTestDocument({ nodes: [frame('f1', 0), createTestNode('shape', { zIndex: 1 }), frame('f2', 2)] }).pages[0];
    const forward = run(p, buildStepOrderCommand(p, ['f1'], 'forward'));
    expect(forward.nodes.map((n) => [n.id, n.zIndex])).toEqual([['f1', 2], ['shape', 1], ['f2', 0]]);
    // The front-most frame has no frame to pass: nothing to do, even with a shape above it.
    expect(buildStepOrderCommand(forward, ['f1'], 'forward')).toBeNull();
  });
});
