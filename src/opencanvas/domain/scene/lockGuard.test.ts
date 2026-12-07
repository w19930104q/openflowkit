import { describe, expect, it } from 'vitest';
import {
  createTestConnector,
  createTestDocument,
  createTestNode,
} from '../../testing/builders/documentBuilder';
import {
  commitDocumentCommand,
  createDocumentHistory,
  redoDocumentCommand,
  undoDocumentCommand,
} from '../../application/history/history';
import { buildDeleteSelectionCommand, buildToggleLockCommand } from '../commands/sceneEdits';
import {
  LockedEditError,
  assertConnectorReverseAllowed,
  assertDeleteSelectionAllowed,
  planDeleteSelection,
} from './lockGuard';

describe('delete lock guard', () => {
  it('reports an own-locked node in a mixed selection and refuses the whole batch', () => {
    const page = createTestDocument({
      nodes: [
        createTestNode('free', { content: { label: 'Free' } }),
        createTestNode('locked', { content: { label: 'Locked', sectionLocked: true } }),
      ],
      connectors: [createTestConnector('edge', 'free', 'locked')],
    }).pages[0]!;

    const plan = planDeleteSelection(page, ['free', 'locked'], []);
    expect([...plan.nodeIds].sort()).toEqual(['free', 'locked']);
    expect([...plan.connectorIds]).toEqual(['edge']);
    expect(plan.blocked).toEqual([
      { id: 'locked', kind: 'node', reason: 'object-lock' },
      { id: 'edge', kind: 'connector', reason: 'endpoint-lock', sourceId: 'locked' },
    ]);

    expect(() => assertDeleteSelectionAllowed(page, ['free', 'locked'], [])).toThrow(LockedEditError);
    expect(page.nodes).toHaveLength(2);
    expect(page.connectors).toHaveLength(1);
  });

  it('inherits a locked layer for every node on that layer', () => {
    const page = createTestDocument({
      layers: [{ id: 'locked-layer', name: 'Locked layer', visible: true, locked: true }],
      nodes: [createTestNode('layered', { layerId: 'locked-layer' })],
    }).pages[0]!;

    const plan = planDeleteSelection(page, ['layered'], []);
    expect(plan.blocked).toEqual([
      { id: 'layered', kind: 'node', reason: 'layer-lock', sourceId: 'locked-layer' },
    ]);
  });

  it('follows an ancestor group lock through nested children and protects incident relations', () => {
    const page = createTestDocument({
      nodes: [
        createTestNode('group', {
          kind: 'group',
          content: { label: 'Protected group', sectionLocked: true },
        }),
        createTestNode('child', { parentId: 'group', content: { label: 'Child' } }),
        createTestNode('grandchild', { parentId: 'child', content: { label: 'Grandchild' } }),
        createTestNode('outside', { content: { label: 'Outside' } }),
      ],
      connectors: [
        createTestConnector('inside', 'child', 'grandchild'),
        createTestConnector('incoming', 'outside', 'child'),
      ],
    }).pages[0]!;

    const plan = planDeleteSelection(page, ['outside', 'child'], []);
    expect([...plan.nodeIds].sort()).toEqual(['child', 'grandchild', 'outside']);
    expect([...plan.connectorIds].sort()).toEqual(['incoming', 'inside']);
    expect(plan.blocked.map((block) => [block.kind, block.id, block.reason])).toEqual([
      ['node', 'child', 'ancestor-lock'],
      ['node', 'grandchild', 'ancestor-lock'],
      ['connector', 'inside', 'endpoint-lock'],
      ['connector', 'incoming', 'endpoint-lock'],
    ]);
    expect(plan.blocked.find((block) => block.id === 'child')?.sourceId).toBe('group');
  });

  it('reports an explicitly selected connector locked as an object', () => {
    const page = createTestDocument({
      nodes: [createTestNode('a'), createTestNode('b')],
      connectors: [createTestConnector('locked-edge', 'a', 'b', { metadata: { locked: true } })],
    }).pages[0]!;

    const plan = planDeleteSelection(page, [], ['locked-edge']);
    expect(plan.blocked).toEqual([
      { id: 'locked-edge', kind: 'connector', reason: 'connector-lock' },
    ]);
  });
});

describe('connector reverse guard', () => {
  it('allows reversing an unlocked relation', () => {
    const page = createTestDocument({
      nodes: [createTestNode('a'), createTestNode('b')],
      connectors: [createTestConnector('edge', 'a', 'b')],
    }).pages[0]!;

    expect(() => assertConnectorReverseAllowed(page, page.connectors[0]!)).not.toThrow();
  });

  it('refuses reversing a relation attached to a layer-locked endpoint', () => {
    const page = createTestDocument({
      layers: [{ id: 'locked-layer', name: 'Locked layer', visible: true, locked: true }],
      nodes: [
        createTestNode('a', { layerId: 'locked-layer' }),
        createTestNode('b'),
      ],
      connectors: [createTestConnector('edge', 'a', 'b')],
    }).pages[0]!;

    expect(() => assertConnectorReverseAllowed(page, page.connectors[0]!)).toThrow(LockedEditError);
  });

  it('refuses reversing a relation inside a locked ancestor group', () => {
    const page = createTestDocument({
      nodes: [
        createTestNode('group', { kind: 'group', content: { sectionLocked: true } }),
        createTestNode('a', { parentId: 'group' }),
        createTestNode('b', { parentId: 'group' }),
      ],
      connectors: [createTestConnector('edge', 'a', 'b')],
    }).pages[0]!;

    const error = (() => {
      try {
        assertConnectorReverseAllowed(page, page.connectors[0]!);
        return null;
      } catch (error) {
        return error;
      }
    })();
    expect(error).toBeInstanceOf(LockedEditError);
    expect((error as LockedEditError).blocked[0]).toMatchObject({
      id: 'edge',
      kind: 'connector',
      reason: 'endpoint-lock',
      sourceId: 'a',
    });
  });
});

describe('lock protection and history', () => {
  it('does not add history for a rejected batch and keeps a later lock through undo/redo', () => {
    const document = createTestDocument({
      nodes: [
        createTestNode('group', { kind: 'group', content: { sectionLocked: true } }),
        createTestNode('child', { parentId: 'group' }),
        createTestNode('free'),
      ],
      connectors: [createTestConnector('edge', 'free', 'child')],
    });
    const lockedPage = document.pages[0]!;
    const history = createDocumentHistory(document);

    expect(() => buildDeleteSelectionCommand(lockedPage, ['free', 'child'], [])).toThrow(LockedEditError);
    expect(history.past).toHaveLength(0);

    let next = commitDocumentCommand(history, buildToggleLockCommand(lockedPage, ['group']));
    const unlockedPage = next.present.pages[0]!;
    next = commitDocumentCommand(
      next,
      buildDeleteSelectionCommand(unlockedPage, ['free', 'child'], []),
    );
    expect(next.present.pages[0]!.nodes.map((node) => node.id)).toEqual(['group']);

    next = undoDocumentCommand(next);
    const restoredPage = next.present.pages[0]!;
    expect(restoredPage.nodes.map((node) => node.id).sort()).toEqual(['child', 'free', 'group']);
    expect(restoredPage.nodes.find((node) => node.id === 'group')?.content.sectionLocked).toBe(false);

    // A protection added after the deletion replay is a new history step; committing it clears the old redo branch.
    next = commitDocumentCommand(next, buildToggleLockCommand(restoredPage, ['group']));
    expect(next.future).toHaveLength(0);
    expect(next.present.pages[0]!.nodes.find((node) => node.id === 'group')?.content.sectionLocked).toBe(true);

    next = undoDocumentCommand(next);
    expect(next.present.pages[0]!.nodes.find((node) => node.id === 'group')?.content.sectionLocked).toBe(false);
    next = redoDocumentCommand(next);
    expect(next.present.pages[0]!.nodes.find((node) => node.id === 'group')?.content.sectionLocked).toBe(true);
    expect(next.present.pages[0]!.nodes.some((node) => node.id === 'child')).toBe(true);
  });
});
