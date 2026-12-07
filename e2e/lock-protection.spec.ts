import { deflateRawSync } from 'node:zlib';
import { expect, test, type Page } from './test';

const DSL = `flowchart
group Protected Group {
  Protected Node -> Protected Peer
}
Free Node -> Protected Node
Kept Source -> Kept Target
`;

interface V2Node {
  id: string;
  parentId: string | null;
  content: { label?: string; sectionLocked?: boolean };
}

interface V2Connector {
  id: string;
  source: { nodeId: string | null };
  target: { nodeId: string | null };
}

interface V2Document {
  pages: {
    layers: { id: string; locked: boolean }[];
    nodes: V2Node[];
    connectors: V2Connector[];
  }[];
}

interface V2State {
  save: string;
  selectedNodes: string[];
  selectedConnector: string | null;
}

const documentOf = (page: Page): Promise<V2Document | null> =>
  page.evaluate(() => (window as unknown as { __V2__?: { getDocument(): V2Document | null } }).__V2__?.getDocument() ?? null);

const stateOf = (page: Page): Promise<V2State> =>
  page.evaluate(() => (window as unknown as { __V2__: { getState(): V2State } }).__V2__.getState());

async function nodeIdByLabel(page: Page, label: string): Promise<string> {
  const document = await documentOf(page);
  const node = document?.pages[0]?.nodes.find((candidate) => candidate.content.label === label);
  if (!node) throw new Error(`missing node ${label}`);
  return node.id;
}

async function connectorBetween(page: Page, source: string, target: string): Promise<V2Connector> {
  const document = await documentOf(page);
  const connector = document?.pages[0]?.connectors.find(
    (candidate) => candidate.source.nodeId === source && candidate.target.nodeId === target,
  );
  if (!connector) throw new Error(`missing connector ${source} -> ${target}`);
  return connector;
}

test('locked ancestry blocks mixed delete and relation reverse, then unlock and retry persists @gate', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(`/#/from/dsl?d=${deflateRawSync(Buffer.from(DSL, 'utf8')).toString('base64url')}`);
  await page.waitForSelector('[data-testid="v2-canvas"]', { timeout: 30_000 });
  await expect.poll(async () => (await documentOf(page))?.pages[0]?.nodes.length ?? 0).toBeGreaterThanOrEqual(6);

  // The DSL landing keeps the code panel open; this scenario drives the Layers list and context bar.
  const codePanel = page.getByRole('complementary', { name: 'Diagram as code' });
  if (await codePanel.isVisible().catch(() => false)) {
    await codePanel.getByRole('button', { name: 'Close panel', exact: true }).click();
  }

  const freeId = await nodeIdByLabel(page, 'Free Node');
  const groupId = await nodeIdByLabel(page, 'Protected Group');
  const protectedId = await nodeIdByLabel(page, 'Protected Node');
  const peerId = await nodeIdByLabel(page, 'Protected Peer');
  const keptSourceId = await nodeIdByLabel(page, 'Kept Source');
  const keptTargetId = await nodeIdByLabel(page, 'Kept Target');
  const externalEdge = await connectorBetween(page, freeId, protectedId);
  const internalEdge = await connectorBetween(page, protectedId, peerId);
  const keptEdge = await connectorBetween(page, keptSourceId, keptTargetId);
  const initialDocument = (await documentOf(page))!;
  const initialNodeIds = initialDocument.pages[0]!.nodes.map((node) => node.id).sort();
  const initialConnectorIds = initialDocument.pages[0]!.connectors.map((connector) => connector.id).sort();

  await page.getByRole('button', { name: 'Layers', exact: true }).click();
  const layers = page.getByRole('complementary', { name: 'Layers' });
  const rowButton = (name: string) => layers.getByRole('button', { name, exact: true });
  const row = (name: string) => layers.locator('.ofk-object-row', { has: page.getByRole('button', { name, exact: true }) });
  const notifications = page.getByRole('region', { name: 'Notifications' });

  // The ancestor group lock inherits to every member and their incident relations.
  await row('Protected Group').hover();
  await layers.getByRole('button', { name: 'Lock Protected Group', exact: true }).click();
  await expect.poll(async () =>
    (await documentOf(page))?.pages[0]?.nodes.find((node) => node.id === groupId)?.content.sectionLocked
  ).toBe(true);
  await expect(layers.getByRole('button', { name: 'Unlock Protected Group', exact: true })).toBeVisible();

  // A genuinely mixed selection: one unlocked shape and a child under the locked group.
  await rowButton('Free Node').click();
  await rowButton('Protected Node').click({ modifiers: ['Shift'] });
  await expect.poll(async () => (await stateOf(page)).selectedNodes.sort()).toEqual([freeId, protectedId].sort());

  await page.keyboard.press('Delete');
  await expect(notifications.getByText('Locked objects are protected')).toBeVisible({ timeout: 10_000 });
  await expect(notifications).toContainText('Protected Node');
  await expect(notifications).toContainText('Free Node → Protected Node');
  await expect.poll(async () => (await documentOf(page))?.pages[0]?.nodes.map((node) => node.id).sort()).toEqual(initialNodeIds);
  await expect.poll(async () => (await documentOf(page))?.pages[0]?.connectors.map((connector) => connector.id).sort()).toEqual(initialConnectorIds);
  await expect.poll(async () => (await stateOf(page)).selectedNodes.sort()).toEqual([freeId, protectedId].sort());
  await page.screenshot({ path: 'test-results/lock-protection-rejected-delete.png', animations: 'disabled' });

  // Select the relation from the Layers list because a locked endpoint is not canvas-hit-testable as an edge.
  await rowButton('Free Node → Protected Node').click();
  await expect.poll(async () => (await stateOf(page)).selectedConnector).toBe(externalEdge.id);
  const contextBar = page.locator('[data-context-bar]');
  await contextBar.getByRole('button', { name: 'Ends', exact: true }).click();
  const endsPanel = page.getByRole('dialog', { name: 'Ends' });
  await endsPanel.getByRole('button', { name: 'Reverse direction' }).click();

  await expect(notifications.getByText('Locked object is protected')).toBeVisible({ timeout: 10_000 });
  await expect(notifications).toContainText('Free Node → Protected Node');
  const rejectedReverse = (await documentOf(page))!.pages[0]!.connectors.find((connector) => connector.id === externalEdge.id)!;
  expect(rejectedReverse.source.nodeId).toBe(freeId);
  expect(rejectedReverse.target.nodeId).toBe(protectedId);
  await page.screenshot({ path: 'test-results/lock-protection-rejected-reverse.png', animations: 'disabled' });
  await endsPanel.getByRole('button', { name: 'Close Ends' }).click();

  // Unlock the ancestor from the same Layers list, then repeat the mixed delete.
  await row('Protected Group').hover();
  await layers.getByRole('button', { name: 'Unlock Protected Group', exact: true }).click();
  await expect.poll(async () =>
    (await documentOf(page))?.pages[0]?.nodes.find((node) => node.id === groupId)?.content.sectionLocked
  ).toBeFalsy();

  await rowButton('Free Node').click();
  await rowButton('Protected Node').click({ modifiers: ['Shift'] });
  await expect.poll(async () => (await stateOf(page)).selectedNodes.sort()).toEqual([freeId, protectedId].sort());
  await page.keyboard.press('Delete');

  const deletedNodeIds = new Set([freeId, protectedId]);
  const expectedNodeIds = initialNodeIds.filter((id) => !deletedNodeIds.has(id));
  const expectedConnectorIds = initialConnectorIds.filter((id) => {
    const connector = initialDocument.pages[0]!.connectors.find((candidate) => candidate.id === id)!;
    return ![connector.source.nodeId, connector.target.nodeId].some((endpoint) => endpoint && deletedNodeIds.has(endpoint));
  });
  await expect.poll(async () => (await documentOf(page))?.pages[0]?.nodes.map((node) => node.id).sort()).toEqual(expectedNodeIds);
  await expect.poll(async () => (await documentOf(page))?.pages[0]?.connectors.map((connector) => connector.id).sort()).toEqual(expectedConnectorIds);
  expect(expectedConnectorIds).toEqual([keptEdge.id]);

  await expect.poll(async () => (await stateOf(page)).save).toBe('saved', { timeout: 15_000 });
  await page.reload();
  await page.waitForSelector('[data-testid="v2-canvas"]', { timeout: 30_000 });
  await expect.poll(async () => (await documentOf(page))?.pages[0]?.nodes.map((node) => node.id).sort()).toEqual(expectedNodeIds);
  await expect.poll(async () => (await documentOf(page))?.pages[0]?.connectors.map((connector) => connector.id).sort()).toEqual(expectedConnectorIds);

  const reloaded = (await documentOf(page))!.pages[0]!;
  expect(reloaded.nodes.find((node) => node.id === groupId)?.content.sectionLocked).toBeFalsy();
  expect(reloaded.nodes.find((node) => node.id === peerId)).toBeTruthy();
  expect(reloaded.nodes.find((node) => node.id === keptSourceId)).toBeTruthy();
  expect(reloaded.nodes.find((node) => node.id === keptTargetId)).toBeTruthy();
  const reloadedKept = reloaded.connectors.find((connector) => connector.id === keptEdge.id)!;
  expect(reloadedKept.source.nodeId).toBe(keptSourceId);
  expect(reloadedKept.target.nodeId).toBe(keptTargetId);
  expect(reloaded.connectors.find((connector) => connector.id === externalEdge.id)).toBeUndefined();
  expect(reloaded.connectors.find((connector) => connector.id === internalEdge.id)).toBeUndefined();
});
