import { useMemo } from 'react';
import type { DocumentCommand } from '../../domain/commands/types';
import type { ScenePage } from '../../domain/document/types';
import type { IconChoice } from '../../domain/nodes/iconNode';
import type { JsonObject } from '../../domain/document/json';
import { V2NodeStylePanels } from './V2NodeStyle';
import { V2ArrangeControls } from './V2ArrangeControls';
import { V2ConnectorStyle } from './V2ConnectorStyle';
import type { ConnectorStylePatch } from '../../domain/commands/styleConnectors';
import type { LockedEditBlock } from '../../domain/scene/lockGuard';
import { connectorSource, relationSourceLabel, safeHttpsUrl } from '../../../dsl/model/relationSource';
import { IconDots, IconExternalLink, IconLayoutSidebarRight, IconTable, IconZoomIn } from '@tabler/icons-react';
import { Button, ContextBar, ContextGroup, Icon, IconButton, Tooltip } from '../design-system';
import { platformKeys } from './v2Shortcuts';

interface V2ContextBarProps {
  readonly page: ScenePage;
  readonly nodeIds: readonly string[];
  readonly connectorId: string | null;
  readonly commit: (command: DocumentCommand) => void;
  readonly onStylePreview: (patch: JsonObject | null) => void;
  /** Sticky defaults: the last committed style patch seeds the next created item. */
  readonly onNodeStyleCommitted: (patch: JsonObject) => void;
  readonly onRemoveIcons: () => void;
  readonly onSetIcon: (icon: IconChoice) => void;
  readonly onConnectorStyleCommitted: (patch: ConnectorStylePatch) => void;
  readonly onLockedEdit?: (blocked: readonly LockedEditBlock[]) => void;
  readonly style: React.CSSProperties;
  /** The selection's screen bounds: style popovers keep clear of them. */
  readonly selection: DOMRect;
  /** The ⋯ button's box: the menu hangs off it. */
  readonly onOpenMenu: (trigger: DOMRect) => void;
  readonly onInspect: () => void;
  /** Single chart selected: jump straight to its data panel. */
  readonly onOpenChartData?: () => void;
  /** A model element with a deeper view selected: the name of that view and the way in. */
  readonly zoomInto?: { readonly name: string; readonly open: () => void };
}

interface ContextBarLayout {
  /** Measured bar width; the caller observes the element. */
  readonly width: number;
  /** Visible canvas edges in viewport px: side panels shrink them. */
  readonly left: number;
  readonly right: number;
}

/** Canvas edges not covered by the layers/workspace panels. */
export function visibleCanvasEdges(root: HTMLElement | null): Pick<ContextBarLayout, 'left' | 'right'> {
  const style = root ? getComputedStyle(root) : null;
  const panel = root?.dataset.workspaceOpen === 'true' ? parseFloat(style?.getPropertyValue('--v2-panel-width') ?? '') || 0 : 0;
  // The left slot holds either the tree or the animation panel; its width is
  // whichever one is open (--v2-left-width follows the panel).
  const left = root?.dataset.leftOpen === 'true' ? parseFloat(style?.getPropertyValue('--v2-left-width') ?? '') || 0 : 0;
  return { left, right: window.innerWidth - panel };
}

/** The edges the selection bar clamps between: the side panels', pulled in to the floating tool and workspace rails. */
export function contextBarEdges(root: HTMLElement | null): Pick<ContextBarLayout, 'left' | 'right'> {
  const { left, right } = visibleCanvasEdges(root);
  const rail = (label: string) => root?.querySelector<HTMLElement>(`[role="toolbar"][aria-label="${label}"]`)?.getBoundingClientRect();
  const tools = rail('Create');
  const workspace = rail('Workspace');
  const inner = {
    left: tools?.width ? Math.max(left, tools.right) : left,
    right: workspace?.width ? Math.min(right, workspace.left) : right,
  };
  // A phone's rails leave too little room: clamp to the panels alone.
  return inner.right - inner.left >= (right - left) / 2 ? inner : { left, right };
}

// Positioned above the selection union, falling below it near the viewport
// top, kept inside the visible canvas. A zero-width anchor is a point
// (selected connector: x at its midpoint, y/height spanning the path) and
// centres the bar on it instead of hanging it to the right.
const BAR_HEIGHT = 48;

// `avoid` (connector label plates) moves the bar below the selection when the spot above would cover one.
export function contextBarStyle(anchor: DOMRect, layout: ContextBarLayout, avoid: readonly DOMRect[] = []): React.CSSProperties {
  const left = anchor.width === 0 ? anchor.x - layout.width / 2 : anchor.x;
  const minLeft = layout.left + 8;
  const x = Math.max(minLeft, Math.min(left, Math.max(minLeft, layout.right - layout.width - 8)));
  // 8px of room: the bar's shadow touching a label reads as covering it.
  const covers = (y: number) => avoid.some((rect) => rect.x - 8 < x + layout.width && rect.x + rect.width + 8 > x
    && rect.y - 8 < y + BAR_HEIGHT && rect.y + rect.height + 8 > y);
  const above = anchor.y - 104;
  // Below clears the + handle that sits ~28px under the selection.
  const below = anchor.y + anchor.height + 40;
  // Both spots blocked (a shape above and below a selected line): lift the bar clear of what it would cover.
  const lifted = Math.min(...avoid.filter((rect) => rect.x - 8 < x + layout.width && rect.x + rect.width + 8 > x
    && rect.y - 8 < above + BAR_HEIGHT && rect.y + rect.height + 8 > above).map((rect) => rect.y)) - BAR_HEIGHT - 8;
  const top = above < 80 ? below
    : !covers(above) ? above
      : !covers(below) ? below
        : lifted >= 80 && !covers(lifted) ? lifted : above;
  return {
    position: 'absolute',
    left: x,
    top: Math.max(80, Math.min(top, window.innerHeight - 144)),
    zIndex: 35,
  };
}

export function sameRect(a: DOMRect, b: DOMRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function unionScreenBounds(rects: readonly (DOMRect | null | undefined)[]): DOMRect | null {
  const boxes = rects.filter((rect): rect is DOMRect => !!rect);
  if (boxes.length === 0) return null;
  const left = Math.min(...boxes.map((box) => box.x));
  const top = Math.min(...boxes.map((box) => box.y));
  const right = Math.max(...boxes.map((box) => box.x + box.width));
  const bottom = Math.max(...boxes.map((box) => box.y + box.height));
  return new DOMRect(left, top, right - left, bottom - top);
}

// I-31: contextual actions use the same command path as keyboard edits.
// Keydown bubbles to the page on purpose: ⌘Z after a swatch click must undo
// (the page ignores keys aimed at inputs; buttons keep Enter/Space/arrows).
export function V2ContextBar(props: V2ContextBarProps): React.JSX.Element {
  const { page } = props;
  // A marquee of shapes and a connector is about the shapes (the host anchors the bar to them); a line alone gets line controls.
  const connectorId = props.nodeIds.length === 0 ? props.connectorId : null;
  const source = useMemo(() => connectorId ? connectorSource(page, connectorId) : null, [page, connectorId]);
  const openMenu = (button: HTMLButtonElement) => props.onOpenMenu(button.getBoundingClientRect());
  if (connectorId) {
    const href = source ? safeHttpsUrl(source.link) : null;
    const text = source ? relationSourceLabel(source.link) : '';
    return (
      <ContextBar label="Connector actions" data-context-bar style={props.style} selection={props.selection}
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}>
        <ContextGroup label="Appearance">
          <V2ConnectorStyle page={props.page} connectorId={connectorId} commit={props.commit}
            onCommitted={props.onConnectorStyleCommitted} onLockedEdit={props.onLockedEdit} />
        </ContextGroup>
        {source ? (
          <ContextGroup label="Source">
            <span className="ofk-v2-connector-source" title={`${source.from} → ${source.to} · ${text}`}>
              {source.from} → {source.to} · {href
                ? <a href={href} target="_blank" rel="noopener noreferrer" aria-label={text}><span className="ofk-v2-connector-source-text">{tail(text)}</span><Icon icon={IconExternalLink} /></a>
                : <span className="ofk-v2-connector-source-text">{tail(text)}</span>}
            </span>
          </ContextGroup>
        ) : null}
        <ContextGroup label="Actions">
          <Tooltip content="Inspect" shortcut={platformKeys('⌥I')}>
            <IconButton variant="quiet" label="Inspect" icon={<Icon icon={IconLayoutSidebarRight} />}
              onClick={props.onInspect} />
          </Tooltip>
          <Tooltip content="More options">
            <IconButton variant="quiet" label="More options" icon={<Icon icon={IconDots} />}
              onClick={(event) => openMenu(event.currentTarget)} />
          </Tooltip>
        </ContextGroup>
      </ContextBar>
    );
  }
  return (
    <ContextBar label="Selection actions" data-context-bar style={props.style} selection={props.selection}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}>
      <ContextGroup label="Appearance">
        <V2NodeStylePanels key={props.nodeIds.join(':')} page={props.page} nodeIds={props.nodeIds}
          commit={props.commit} onPreview={props.onStylePreview} onCommitted={props.onNodeStyleCommitted}
          onRemoveIcons={props.onRemoveIcons} onSetIcon={props.onSetIcon} />
      </ContextGroup>
      {props.onOpenChartData ? (
        <ContextGroup label="Data">
          <Tooltip content="Edit chart data">
            <Button variant="secondary" onClick={props.onOpenChartData}>
              <Icon icon={IconTable} /> Data
            </Button>
          </Tooltip>
        </ContextGroup>
      ) : null}
      <ContextGroup label="Arrange">
        <V2ArrangeControls page={props.page} nodeIds={props.nodeIds} commit={props.commit} />
      </ContextGroup>
      <ContextGroup label="Actions">
        {props.zoomInto ? (
          <Tooltip content={`Open ${props.zoomInto.name}`} shortcut={platformKeys('↵')}>
            <IconButton variant="quiet" label={`Open ${props.zoomInto.name}`} icon={<Icon icon={IconZoomIn} />}
              onClick={props.zoomInto.open} />
          </Tooltip>
        ) : null}
        <Tooltip content="Inspect" shortcut={platformKeys('⌥I')}>
          <IconButton variant="quiet" label="Inspect" icon={<Icon icon={IconLayoutSidebarRight} />}
            onClick={props.onInspect} />
        </Tooltip>
        <Tooltip content="More options">
          <IconButton variant="quiet" label="More options" icon={<Icon icon={IconDots} />}
            onClick={(event) => openMenu(event.currentTarget)} />
        </Tooltip>
      </ContextGroup>
    </ContextBar>
  );
}

/** Keep the end of a long path (file name and line); the full text is in the title. */
function tail(text: string, max = 44): string {
  return text.length > max ? `…${text.slice(-(max - 1))}` : text;
}
