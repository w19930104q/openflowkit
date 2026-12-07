import { readFileSync } from 'node:fs';
import { expect, test, type Page } from './test';
import { centreOf, clickNode, drawShape, doc, openCanvas, rect, state } from './helpers';

type Transform = {
  readonly translation: { readonly x: number; readonly y: number };
  readonly rotationRadians: number;
  readonly scale: { readonly x: number; readonly y: number };
};

type NodeRecord = {
  readonly id: string;
  readonly kind: string;
  readonly parentId: string | null;
  readonly zIndex: number;
  readonly transform: Transform;
  readonly size: { readonly width: number; readonly height: number };
};

type ConnectorRecord = {
  readonly id: string;
  readonly source: { readonly nodeId: string | null };
  readonly target: { readonly nodeId: string | null };
};

type Diagram = {
  readonly id: string;
  readonly pages: readonly [{
    readonly nodes: readonly NodeRecord[];
    readonly connectors: readonly ConnectorRecord[];
  }];
};

const diagram = async (page: Page): Promise<Diagram | null> => (await doc(page)) as unknown as Diagram | null;
const requireDiagram = async (page: Page): Promise<Diagram> => {
  const value = await diagram(page);
  if (!value) throw new Error('V2 document API is unavailable');
  return value;
};
const nodeRecord = async (page: Page, id: string): Promise<NodeRecord> => {
  const node = (await requireDiagram(page)).pages[0]!.nodes.find((candidate) => candidate.id === id);
  if (!node) throw new Error(`missing node ${id}`);
  return node;
};
const canvasCenter = async (page: Page, id: string): Promise<{ x: number; y: number }> => {
  const bounds = await rect(page, id);
  if (!bounds) throw new Error(`missing rect for ${id}`);
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
};
const treeSummary = async (page: Page) => {
  const pageData = (await requireDiagram(page)).pages[0]!;
  return {
    nodes: pageData.nodes.map((node) => ({
      id: node.id,
      kind: node.kind,
      parentId: node.parentId,
      zIndex: node.zIndex,
      translation: node.transform.translation,
      rotationRadians: node.transform.rotationRadians,
      size: node.size,
    })),
    connectors: pageData.connectors.map((connector) => ({
      id: connector.id,
      source: connector.source.nodeId,
      target: connector.target.nodeId,
    })),
  };
};

test('nested grouping works in one parent, position rotation keeps centre, rejection and undo restore the tree @gate', async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await openCanvas(page);
  await expect.poll(() => page.url(), { timeout: 20_000 }).toContain('#/d/');

  const a = await drawShape(page, 'r', 360, 330);
  const b = await drawShape(page, 'r', 760, 330);
  const outside = await drawShape(page, 'r', 1180, 700);

  // Draw the connection before grouping. Grouping and reparenting must never
  // change its endpoint ids.
  await page.getByTestId('v2-canvas').focus();
  await page.keyboard.press('a');
  const aConnect = await centreOf(page, a);
  const bConnect = await centreOf(page, b);
  await page.mouse.move(aConnect.x, aConnect.y);
  await page.mouse.down();
  await page.mouse.move(bConnect.x, bConnect.y, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await state(page)).connectors).toHaveLength(1);
  const edge = (await requireDiagram(page)).pages[0]!.connectors[0]!;
  expect(edge.source.nodeId).toBe(a);
  expect(edge.target.nodeId).toBe(b);
  await page.keyboard.press('v');

  // Create the outer UI group with ⌘G.
  await clickNode(page, a);
  await clickNode(page, b, 'Shift');
  await expect.poll(async () => (await state(page)).selectedNodes.toSorted()).toEqual([a, b].toSorted());
  await page.keyboard.press('Control+g');
  await expect.poll(async () => (await state(page)).selectedNodes).toHaveLength(1);
  const outer = (await state(page)).selectedNodes[0]!;
  expect(outer).not.toBe(a);
  expect((await nodeRecord(page, a)).parentId).toBe(outer);
  expect((await nodeRecord(page, b)).parentId).toBe(outer);

  const baseline = await treeSummary(page);
  const centersBeforeSubgroup = {
    [a]: await canvasCenter(page, a),
    [b]: await canvasCenter(page, b),
  } as const;

  // Double-click enters the outer group, then Shift-click selects its two
  // siblings and ⌘G wraps them in a real nested subgroup.
  const aEnter = await centreOf(page, a);
  await page.mouse.dblclick(aEnter.x, aEnter.y);
  await expect.poll(async () => (await state(page)).selectedNodes).toEqual([a]);
  await clickNode(page, b, 'Shift');
  await expect.poll(async () => (await state(page)).selectedNodes.toSorted()).toEqual([a, b].toSorted());
  await page.keyboard.press('Control+g');

  await expect.poll(async () => (await state(page)).selectedNodes).toHaveLength(1);
  const inner = (await state(page)).selectedNodes[0]!;
  expect(inner).not.toBe(outer);
  const innerNode = await nodeRecord(page, inner);
  expect(innerNode.kind).toBe('group');
  expect(innerNode.parentId).toBe(outer);
  expect((await nodeRecord(page, a)).parentId).toBe(inner);
  expect((await nodeRecord(page, b)).parentId).toBe(inner);
  expect((await requireDiagram(page)).pages[0]!.connectors[0]).toMatchObject({
    id: edge.id,
    source: { nodeId: a },
    target: { nodeId: b },
  });

  for (const id of [a, b] as const) {
    const before = centersBeforeSubgroup[id];
    await expect.poll(async () => {
      const center = await canvasCenter(page, id);
      return Math.hypot(center.x - before.x, center.y - before.y);
    }, { timeout: 5_000 }).toBeLessThan(2);
  }

  // Enter the new subgroup and use the Position panel's Rotation field.
  const aInside = await centreOf(page, a);
  await page.mouse.dblclick(aInside.x, aInside.y);
  await expect.poll(async () => (await state(page)).selectedNodes).toEqual([a]);
  await page.locator('[data-context-bar]').getByRole('button', { name: 'Arrange', exact: true }).click();
  const arrange = page.getByRole('dialog', { name: 'Arrange', exact: true });
  const rotation = arrange.getByRole('spinbutton', { name: 'Rotation', exact: true });
  await expect(rotation).toBeVisible();

  const zBeforeLayer = (await nodeRecord(page, a)).zIndex;
  await arrange.getByRole('button', { name: 'Bring forward', exact: true }).click();
  await expect.poll(async () => (await nodeRecord(page, a)).zIndex).not.toBe(zBeforeLayer);
  const centerBeforeRotation = await canvasCenter(page, a);

  await rotation.fill('45');
  await rotation.press('Enter');
  await expect.poll(async () => (await nodeRecord(page, a)).transform.rotationRadians, { timeout: 5_000 })
    .toBeCloseTo(Math.PI / 4, 3);
  const rotatedCenter = await canvasCenter(page, a);
  expect(Math.hypot(rotatedCenter.x - centerBeforeRotation.x, rotatedCenter.y - centerBeforeRotation.y)).toBeLessThan(2);

  // A selection crossing the subgroup and the page is a mixed-parent choice:
  // the command is refused, the toast explains the rule, and no document record changes.
  await clickNode(page, outside, 'Shift');
  await expect.poll(async () => (await state(page)).selectedNodes.toSorted()).toEqual([a, outside].toSorted());
  const beforeCrossLayer = await treeSummary(page);
  await page.keyboard.press('Control+g');
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText(/Group works only in one container/i)).toBeVisible();
  expect(await treeSummary(page)).toEqual(beforeCrossLayer);
  await expect.poll(async () => (await state(page)).selectedNodes.toSorted()).toEqual([a, outside].toSorted());
  await page.getByRole('region', { name: 'Notifications' }).getByRole('button', { name: 'Dismiss' }).click();

  // Undo rotation, the sibling layer step, then the subgroup batch. The last
  // undo restores the original outer tree and every local transform exactly.
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await nodeRecord(page, a)).transform.rotationRadians).toBeLessThan(0.001);
  expect((await nodeRecord(page, a)).parentId).toBe(inner);
  const centerAfterRotationUndo = await canvasCenter(page, a);
  expect(Math.hypot(
    centerAfterRotationUndo.x - centerBeforeRotation.x,
    centerAfterRotationUndo.y - centerBeforeRotation.y,
  )).toBeLessThan(2);

  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await nodeRecord(page, a)).zIndex).toBe(zBeforeLayer);
  expect((await nodeRecord(page, b)).zIndex).toBe(1);

  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await requireDiagram(page)).pages[0]!.nodes.some((node) => node.id === inner)).toBe(false);
  expect(await treeSummary(page)).toEqual(baseline);
  for (const id of [a, b] as const) {
    const before = centersBeforeSubgroup[id];
    const restored = await canvasCenter(page, id);
    expect(Math.hypot(restored.x - before.x, restored.y - before.y)).toBeLessThan(2);
  }

  // Redo the three intents to leave the checked nested + rotated file state.
  for (let redo = 0; redo < 3; redo += 1) {
    await page.keyboard.press('Control+Shift+z');
  }
  await expect.poll(async () => (await nodeRecord(page, a)).parentId).toBe(inner);
  await expect.poll(async () => (await nodeRecord(page, a)).transform.rotationRadians, { timeout: 5_000 })
    .toBeCloseTo(Math.PI / 4, 3);
  expect((await nodeRecord(page, inner)).parentId).toBe(outer);

  const originalDocumentId = (await requireDiagram(page)).id;

  // Export the live document as JSON and reopen that file through the editor's
  // real Open file… path. Node ids and parent links survive the file round trip.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Canvas menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Export…', exact: true }).click();
  const exportDialog = page.getByRole('dialog', { name: 'Export', exact: true });
  await expect(exportDialog).toBeVisible();
  await exportDialog.getByRole('radio', { name: 'JSON', exact: true }).check({ force: true });
  const download = page.waitForEvent('download');
  await exportDialog.getByRole('button', { name: 'Download', exact: true }).click();
  const downloaded = await download;
  const file = testInfo.outputPath('nested-groups-roundtrip.json');
  await downloaded.saveAs(file);

  const exported = JSON.parse(readFileSync(file, 'utf8')) as Diagram;
  const exportedPage = exported.pages[0]!;
  expect(exportedPage.nodes.find((node) => node.id === inner)?.parentId).toBe(outer);
  expect(exportedPage.nodes.find((node) => node.id === a)?.parentId).toBe(inner);
  expect(exportedPage.connectors[0]).toMatchObject({ id: edge.id, source: { nodeId: a }, target: { nodeId: b } });

  await exportDialog.getByRole('button', { name: 'Close panel', exact: true }).click();
  await page.getByRole('button', { name: 'Canvas menu', exact: true }).click();
  const fileChooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Open file…', exact: true }).click();
  await (await fileChooser).setFiles(file);

  await expect.poll(async () => page.evaluate((oldDocumentId) => {
    const api = (window as unknown as {
      __V2__?: { getDocument?: () => { id?: string } | null };
    }).__V2__;
    const id = api?.getDocument?.()?.id ?? null;
    return id && id !== oldDocumentId ? id : null;
  }, originalDocumentId), { timeout: 20_000 }).not.toBeNull();
  await expect.poll(async () => (await requireDiagram(page)).pages[0]!.nodes.length, { timeout: 20_000 }).toBe(5);
  await expect.poll(async () => (await nodeRecord(page, inner)).parentId, { timeout: 20_000 }).toBe(outer);
  const reopened = await requireDiagram(page);
  const reopenedPage = reopened.pages[0]!;
  expect(reopenedPage.nodes.find((node) => node.id === outer)?.parentId).toBeNull();
  expect(reopenedPage.nodes.find((node) => node.id === inner)).toMatchObject({ kind: 'group', parentId: outer });
  expect(reopenedPage.nodes.find((node) => node.id === a)).toMatchObject({ parentId: inner });
  expect(reopenedPage.nodes.find((node) => node.id === b)).toMatchObject({ parentId: inner });
  expect(reopenedPage.nodes.find((node) => node.id === a)?.transform.rotationRadians).toBeCloseTo(Math.PI / 4, 3);
  expect(reopenedPage.connectors.find((connector) => connector.id === edge.id)).toMatchObject({
    source: { nodeId: a },
    target: { nodeId: b },
  });

  // The reopened renderer still places the rotated member inside its subgroup.
  const reopenedInner = await rect(page, inner);
  const reopenedA = await rect(page, a);
  expect(reopenedInner && reopenedA).toBeTruthy();
  const aCenterX = reopenedA!.x + reopenedA!.width / 2;
  const aCenterY = reopenedA!.y + reopenedA!.height / 2;
  expect(aCenterX).toBeGreaterThanOrEqual(reopenedInner!.x - 2);
  expect(aCenterX).toBeLessThanOrEqual(reopenedInner!.x + reopenedInner!.width + 2);
  expect(aCenterY).toBeGreaterThanOrEqual(reopenedInner!.y - 2);
  expect(aCenterY).toBeLessThanOrEqual(reopenedInner!.y + reopenedInner!.height + 2);
});
