import { memo, useState, useRef, useEffect, useLayoutEffect, useMemo, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useDialogFocus } from '../ui/useDialogFocus';
import { useModelerStore } from '../../store/modelerStore';
import { useViewportStore } from '../../store/viewportStore';
import { useTreeUiStore } from '../../store/treeUiStore';
import { NODE_LABELS, nodeSummary, expectedChildren, incompleteNodeIds } from '../../types/operations';
import type { SDFNodeUI } from '../../types/operations';

const KIND_COLORS: Record<string, string> = {
  box: '#4aba7a', sphere: '#4aba7a', cylinder: '#4aba7a', torus: '#4aba7a',
  cone: '#4aba7a', capsule: '#4aba7a', ellipsoid: '#4aba7a',
  union: '#a878e8', subtract: '#a878e8', intersect: '#a878e8',
  shell: '#d4a04a', offset: '#d4a04a', round: '#d4a04a', mirror: '#d4a04a', halfSpace: '#d4a04a',
  linearPattern: '#e06888', circularPattern: '#e06888',
  translate: '#5b9ee8', rotate: '#5b9ee8', scale: '#5b9ee8',
  text: '#4aba7a',
};

const INDENT = 10;
const MAX_VISUAL_DEPTH = 6;

interface Props {
  node: SDFNodeUI;
  depth: number;
  isLast?: boolean;
  incompleteIds?: Set<string>;
  forceExpanded?: boolean;
  groupNames?: string[];
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

function useStableSet(value: Set<string>): Set<string> {
  const stable = useRef(value);
  if (!sameSet(stable.current, value)) stable.current = value;
  return stable.current;
}

function useStableStrings(value: string[]): string[] {
  const stable = useRef(value);
  if (stable.current.length !== value.length || stable.current.some((item, index) => item !== value[index])) {
    stable.current = value;
  }
  return stable.current;
}

export const TreeNode = memo(function TreeNode({ node, depth, isLast = true, incompleteIds: incompleteIdsProp, forceExpanded = false, groupNames: groupNamesProp }: Props) {
  // Only subscribe to tree at the root level (when incompleteIdsProp is not provided)
  const tree = useModelerStore((s) => incompleteIdsProp ? null : s.tree);
  // Subscribe to row-local booleans. Selecting or expanding one item should
  // not notify every visible row through a shared array/Set identity change.
  const isPrimary = useModelerStore((s) => s.selectedNodeId === node.id);
  const rootHasSelection = useModelerStore((s) => depth === 0 && s.selectedNodeId !== null);
  const isSelected = useModelerStore((s) => s.selectedNodeIds.includes(node.id));
  const isExplicitlyExpanded = useModelerStore((s) => s.expandedNodes.has(node.id));
  const selectNode = useModelerStore((s) => s.selectNode);
  const toggleExpanded = useModelerStore((s) => s.toggleExpanded);
  const toggleNode = useModelerStore((s) => s.toggleNode);
  const removeNode = useModelerStore((s) => s.removeNode);
  const duplicateSelected = useModelerStore((s) => s.duplicateSelected);
  const moveNode = useModelerStore((s) => s.moveNode);
  const addNodeFromData = useModelerStore((s) => s.addNodeFromData);
  const renameNode = useModelerStore((s) => s.renameNode);
  const setNodeGroup = useModelerStore((s) => s.setNodeGroup);
  // Subscribe to booleans so only rows whose hover state changes re-render.
  const isHovered = useViewportStore((s) => s.hoveredNodeId === node.id);
  const setHoveredNode = useViewportStore((s) => s.setHoveredNode);
  const movingNodeId = useTreeUiStore((s) => s.movingNodeId);
  const beginMove = useTreeUiStore((s) => s.beginMove);
  const cancelMove = useTreeUiStore((s) => s.cancelMove);
  const isLocked = useTreeUiStore((s) => s.lockedNodeIds.has(node.id));
  const isHidden = useTreeUiStore((s) => s.hiddenNodeIds.has(node.id));
  const isolatedNodeId = useTreeUiStore((s) => s.isolatedNodeId);
  const toggleLocked = useTreeUiStore((s) => s.toggleLocked);
  const toggleHidden = useTreeUiStore((s) => s.toggleHidden);
  const isolate = useTreeUiStore((s) => s.isolate);
  const [dragOver, setDragOver] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftLabel, setDraftLabel] = useState(node.label);
  const [actionsAnchor, setActionsAnchor] = useState<HTMLButtonElement | null>(null);
  const closeActions = () => setActionsAnchor(null);

  // Compute incomplete IDs once at the root, pass down to children
  const computedIncompleteIds = useMemo(
    () => incompleteIdsProp ?? incompleteNodeIds(tree),
    [incompleteIdsProp, tree],
  );
  // Numeric edits replace the root path but do not normally change structural
  // completeness. Preserve identity so memoized sibling rows can bail out.
  const incompleteIds = useStableSet(computedIncompleteIds);
  const isIncomplete = node.enabled && incompleteIds.has(node.id);
  const isMoving = movingNodeId === node.id;
  const isMoveTarget = !!movingNodeId && !isMoving;

  const rowRef = useRef<HTMLDivElement>(null);
  const expected = expectedChildren(node.kind);
  const hasChildren = node.children.length > 0 || expected > 0;
  const isExpanded = forceExpanded || isExplicitlyExpanded || isIncomplete;
  const missingSlots = Math.max(0, expected - node.children.length);
  const summary = nodeSummary(node);
  const color = KIND_COLORS[node.kind] || '#888';
  const kindLabel = NODE_LABELS[node.kind] || node.kind;
  const displayLabel = node.label || kindLabel;
  const accessibleLabel = displayLabel === kindLabel ? kindLabel : `${displayLabel}, ${kindLabel}`;
  const computedGroupNames = useMemo(() => {
    if (groupNamesProp) return groupNamesProp;
    const names = new Set<string>();
    const visit = (current: SDFNodeUI | null) => {
      if (!current) return;
      if (current.group) names.add(current.group);
      current.children.forEach(visit);
    };
    visit(tree ?? node);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [groupNamesProp, tree, node]);
  const groupNames = useStableStrings(computedGroupNames);
  const visualDepth = Math.min(depth, MAX_VISUAL_DEPTH);
  const leftPad = visualDepth * INDENT + 6;

  // Scroll selected node into view (e.g. after viewport pick)
  useEffect(() => {
    if (isSelected && rowRef.current) {
      rowRef.current.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }
  }, [isSelected]);

  return (
    <div className="relative">
      {/* Vertical thread line from parent */}
      {depth > 0 && (
        <div
          className="absolute top-0"
          style={{
            left: `${(visualDepth - 1) * INDENT + 6 + 4}px`,
            width: '1px',
            height: isLast ? '13px' : '100%',
            background: 'var(--border-subtle)',
          }}
        />
      )}

      {/* Horizontal stub connecting thread to node */}
      {depth > 0 && (
        <div
          className="absolute"
          style={{
            left: `${(visualDepth - 1) * INDENT + 6 + 4}px`,
            top: '12px',
            width: `${INDENT - 4}px`,
            height: '1px',
            background: 'var(--border-subtle)',
          }}
        />
      )}

      {/* Node row */}
      <div
        ref={rowRef}
        role="treeitem"
        tabIndex={isPrimary || (!rootHasSelection && depth === 0) ? 0 : -1}
        aria-selected={isSelected}
        aria-expanded={hasChildren ? isExpanded : undefined}
        aria-label={`${accessibleLabel}${isIncomplete ? ', incomplete' : ''}${node.enabled ? '' : ', disabled'}${isLocked ? ', locked' : ''}${isHidden ? ', hidden in viewport' : ''}${isolatedNodeId === node.id ? ', isolated' : ''}`}
        className="flex items-center gap-1 pr-1.5 h-[26px] tap-h cursor-pointer relative"
        style={{
          paddingLeft: `${leftPad}px`,
          background: isMoveTarget ? 'rgba(91,140,223,0.18)'
            : isMoving ? 'var(--accent-subtle)'
            : isSelected ? 'var(--accent-subtle)'
            : dragOver ? 'rgba(91,140,223,0.1)'
            : isHovered ? 'var(--bg-hover)'
            : isIncomplete ? 'rgba(212,90,90,0.08)' : 'transparent',
          borderLeft: isMoving ? '2px solid var(--accent-blue)'
            : isSelected ? `2px solid var(--accent)`
            : isHovered ? '2px solid rgba(255,255,255,0.35)'
            : isIncomplete ? '2px solid rgba(212,90,90,0.5)' : '2px solid transparent',
          opacity: node.enabled && !isHidden ? 1 : 0.35,
        }}
        onClick={(event) => {
          // While a move is in flight the whole row is a destination, so a tap
          // places the node instead of changing the selection. Tapping the node
          // being moved is the cancel.
          if (movingNodeId) {
            if (movingNodeId !== node.id) moveNode(movingNodeId, node.id, true);
            cancelMove();
            return;
          }
          if (!isLocked) selectNode(node.id, event.metaKey || event.ctrlKey ? 'toggle' : event.shiftKey ? 'range' : 'replace');
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (movingNodeId) {
              if (movingNodeId !== node.id) moveNode(movingNodeId, node.id, true);
              cancelMove();
            } else if (!isLocked) selectNode(node.id, event.metaKey || event.ctrlKey ? 'toggle' : event.shiftKey ? 'range' : 'replace');
          } else if (event.key === 'ArrowRight' && hasChildren && !isExpanded) {
            event.preventDefault(); toggleExpanded(node.id);
          } else if (event.key === 'ArrowLeft' && hasChildren && isExpanded) {
            event.preventDefault(); toggleExpanded(node.id);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const rows = [...event.currentTarget.closest('[role="tree"]')?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []];
            const index = rows.indexOf(event.currentTarget);
            rows[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
          }
        }}
        onMouseEnter={() => setHoveredNode(node.id)}
        onMouseLeave={() => setHoveredNode(null)}
        draggable={!renaming && !isLocked}
        onDragStart={(e) => {
          e.dataTransfer.setData('text/plain', node.id);
          e.dataTransfer.effectAllowed = 'move';
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = e.dataTransfer.types.includes('application/sinter-node') ? 'copy' : 'move';
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setDragOver(false);
          const paletteData = e.dataTransfer.getData('application/sinter-node');
          if (paletteData) {
            try { addNodeFromData(node.id, JSON.parse(paletteData)); } catch {}
            return;
          }
          const sourceId = e.dataTransfer.getData('text/plain');
          if (sourceId && sourceId !== node.id) {
            moveNode(sourceId, node.id, true);
          }
        }}
      >
        {/* Expand/collapse */}
        {hasChildren ? (
          <button
            className="w-4 h-4 tap flex items-center justify-center shrink-0"
            style={{ color: 'var(--text-muted)', fontSize: '8px' }}
            onClick={(e) => { e.stopPropagation(); toggleExpanded(node.id); }}
            title={isExpanded ? 'Collapse' : 'Expand'}
            aria-label={isExpanded ? 'Collapse' : 'Expand'}
            aria-expanded={isExpanded}
          >
            {isExpanded ? '\u25BC' : '\u25B6'}
          </button>
        ) : (
          <span className="w-4 tap-w shrink-0" />
        )}

        {/* Persistent touch target for additive selection; modifier keys are
            still the faster desktop path, but are not available on tablets. */}
        <button
          type="button"
          aria-label={isSelected ? `Remove ${displayLabel} from selection` : `Add ${displayLabel} to selection`}
          aria-pressed={isSelected}
          title={isSelected ? 'Remove from selection' : 'Add to selection'}
          className="w-4 h-4 tap flex items-center justify-center shrink-0 rounded text-[10px]"
          style={{
            color: isSelected ? 'var(--bg-deep)' : 'var(--text-muted)',
            background: isSelected ? 'var(--accent)' : 'transparent',
            border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--border-default)'}`,
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (!isLocked) selectNode(node.id, 'toggle');
          }}
        >
          {isSelected ? '✓' : '+'}
        </button>

        {/* Kind color pip */}
        <span
          className="w-[6px] h-[6px] rounded-full shrink-0"
          style={{ background: color }}
        />

        {/* Label */}
        {renaming ? (
          <input
            autoFocus
            aria-label={`Rename ${node.label}`}
            value={draftLabel}
            maxLength={256}
            className="min-w-0 w-28 h-5 px-1 rounded text-[11px]"
            style={{ background: 'var(--bg-deep)', color: 'var(--text-primary)', border: '1px solid var(--accent)' }}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => setDraftLabel(event.target.value)}
            onBlur={() => { renameNode(node.id, draftLabel); setRenaming(false); }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter') event.currentTarget.blur();
              if (event.key === 'Escape') { setDraftLabel(node.label); setRenaming(false); rowRef.current?.focus(); }
            }}
          />
        ) : (
          <span
            className="text-[11px] font-medium truncate shrink-0 max-w-28"
            style={{ color: isIncomplete ? '#d45a5a' : isSelected ? 'var(--text-primary)' : 'var(--text-secondary)' }}
            title={`${displayLabel} (${kindLabel})`}
            onDoubleClick={(event) => { event.stopPropagation(); if (!isLocked) { setDraftLabel(node.label); setRenaming(true); } }}
          >
            {displayLabel}
          </span>
        )}

        {/* Incomplete warning */}
        {isIncomplete && (
          <span
            className="text-[9px] shrink-0"
            style={{ color: '#d45a5a' }}
            title={missingSlots > 0 ? `Needs ${missingSlots} more ${missingSlots === 1 ? 'child' : 'children'}` : 'Has incomplete children'}
          >
            {'\u26A0'}
          </span>
        )}

        {/* Summary */}
        <span
          className="text-[10px] truncate flex-1 font-mono"
          style={{ color: 'var(--text-muted)' }}
        >
          {summary}
        </span>

        {node.group && (
          <span className="max-w-20 truncate rounded px-1 text-[9px]" style={{ color: 'var(--accent-blue)', background: 'rgba(91,140,223,0.12)' }} title={`Group: ${node.group}`}>
            {node.group}
          </span>
        )}

        {/* One discoverable action menu instead of eight cramped icon targets. */}
        <button
          type="button"
          aria-label={`Actions for ${displayLabel}`}
          aria-haspopup="dialog"
          aria-expanded={Boolean(actionsAnchor)}
          className={`w-5 h-5 tap shrink-0 flex items-center justify-center rounded text-[13px] cursor-pointer ${isSelected ? 'opacity-100' : 'opacity-0 group-hover-actions'}`}
          style={{ color: 'var(--text-muted)' }}
          onClick={(event) => { event.stopPropagation(); setActionsAnchor(event.currentTarget); }}
        >
          ⋯
        </button>
        {actionsAnchor && (
          <NodeActionsDialog label={displayLabel} anchor={actionsAnchor} onDismiss={closeActions}>
            <button disabled={isLocked} onClick={() => { setDraftLabel(node.label); setRenaming(true); closeActions(); }} className="w-full tap-h text-left px-2 py-1.5 text-[11px] disabled:opacity-40">Rename</button>
            <label className="block px-2 py-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>
              Group
              <select
                aria-label={`Group ${displayLabel}`}
                value={node.group ?? ''}
                onChange={(event) => {
                  const value = event.target.value;
                  setNodeGroup(node.id, value === '__new' ? `${displayLabel} group` : value || null);
                  closeActions();
                }}
                className="mt-1 w-full tap-h rounded px-1 text-[11px]"
                style={{ background: 'var(--bg-deep)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }}
              >
                <option value="">Ungrouped</option>
                {groupNames.map((group) => <option key={group} value={group}>{group}</option>)}
                {!node.group && <option value="__new">Create “{displayLabel} group”</option>}
              </select>
            </label>
            <button onClick={() => { toggleHidden(node.id); closeActions(); }} className="w-full tap-h text-left px-2 py-1.5 text-[11px]">{isHidden ? 'Show in viewport' : 'Hide in viewport'}</button>
            <button onClick={() => { isolate(isolatedNodeId === node.id ? null : node.id); closeActions(); }} className="w-full tap-h text-left px-2 py-1.5 text-[11px]">{isolatedNodeId === node.id ? 'Exit isolate' : 'Isolate in viewport'}</button>
            <button onClick={() => { if (!isLocked && isSelected) selectNode(null); toggleLocked(node.id); closeActions(); }} className="w-full tap-h text-left px-2 py-1.5 text-[11px]">{isLocked ? 'Unlock' : 'Lock'}</button>
            <button onClick={() => { if (isMoving) cancelMove(); else beginMove(node.id); closeActions(); }} className="w-full tap-h text-left px-2 py-1.5 text-[11px]">{isMoving ? 'Cancel move' : 'Move into another node'}</button>
            <button onClick={() => { selectNode(node.id); duplicateSelected(); closeActions(); }} className="w-full tap-h text-left px-2 py-1.5 text-[11px]">Duplicate</button>
            <button onClick={() => { toggleNode(node.id); closeActions(); }} className="w-full tap-h text-left px-2 py-1.5 text-[11px]">{node.enabled ? 'Disable geometry' : 'Enable geometry'}</button>
            <button onClick={() => { removeNode(node.id); closeActions(); }} className="w-full tap-h text-left px-2 py-1.5 text-[11px]" style={{ color: 'var(--accent-red)' }}>Delete</button>
          </NodeActionsDialog>
        )}
      </div>

      {/* Children + placeholder slots */}
      {hasChildren && isExpanded && (
        <div className="relative">
          {node.children.map((child, i) => (
            child.kind === '_empty' ? (
              <PlaceholderSlot
                key={child.id}
                slot={i}
                slotLabel={node.kind === 'subtract' ? (i === 0 ? 'base' : 'cutter') : undefined}
                parentId={node.id}
                depth={depth + 1}
                isLast={i === node.children.length - 1 && missingSlots === 0}
                urgent={isIncomplete}
              />
            ) : (
              <TreeNode
                key={child.id}
                node={child}
                depth={depth + 1}
                isLast={i === node.children.length - 1 && missingSlots === 0}
                incompleteIds={incompleteIds}
                forceExpanded={forceExpanded}
                groupNames={groupNames}
              />
            )
          ))}
          {Array.from({ length: missingSlots }).map((_, i) => (
            <PlaceholderSlot
              key={`empty-${i}`}
              slot={node.children.length + i}
              slotLabel={node.kind === 'subtract' ? (node.children.length + i === 0 ? 'base' : 'cutter') : undefined}
              parentId={node.id}
              depth={depth + 1}
              isLast={i === missingSlots - 1}
              urgent={isIncomplete}
            />
          ))}
        </div>
      )}
    </div>
  );
});

// A native modal escapes scroll clipping and any opacity on a disabled row.
// Keep touch actions centered and desktop actions next to the invoking button.
function NodeActionsDialog({ label, anchor, onDismiss, children }: {
  label: string;
  anchor: HTMLButtonElement;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useDialogFocus(ref, onDismiss);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (dialog.showModal) dialog.showModal();
    else dialog.open = true;
    const position = () => {
      if (!window.matchMedia?.('(pointer: fine)').matches) return;
      const rect = anchor.getBoundingClientRect();
      const below = rect.bottom + 4;
      const above = rect.top - dialog.offsetHeight - 4;
      const maxTop = window.innerHeight - dialog.offsetHeight - 8;
      dialog.style.margin = '0';
      dialog.style.left = Math.max(8, rect.right - dialog.offsetWidth) + 'px';
      dialog.style.top = Math.max(8, below <= maxTop ? below : above) + 'px';
    };
    position();
    window.addEventListener('resize', position);
    return () => {
      window.removeEventListener('resize', position);
      dialog.close?.();
    };
  }, [anchor]);

  return (
    <dialog
      ref={ref}
      aria-label={`${label} actions`}
      className="fixed inset-0 m-auto w-60 rounded-lg shadow-lg overflow-y-auto overscroll-contain backdrop:bg-black/40"
      style={{
        maxHeight: 'calc(100dvh - 2rem - env(safe-area-inset-bottom, 0px))',
        background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-default)',
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onDismiss();
      }}
      onCancel={onDismiss}
    >
      <div className="px-1 pb-1 cursor-default">
        <div className="flex items-center justify-between gap-2 pl-2 py-1 border-b border-white/10">
          <span className="text-xs font-medium truncate">{label}</span>
          <button type="button" aria-label="Close node actions" className="tap shrink-0 size-6 flex items-center justify-center rounded" onClick={onDismiss}>
            <X size={14} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

function PlaceholderSlot({ parentId, slot, depth, isLast, urgent, slotLabel }: { slot: number; slotLabel?: string; parentId: string; depth: number; isLast: boolean; urgent?: boolean }) {
  const moveNode = useModelerStore((s) => s.moveNode);
  const addNodeFromData = useModelerStore((s) => s.addNodeFromData);
  const movingNodeId = useTreeUiStore((s) => s.movingNodeId);
  const cancelMove = useTreeUiStore((s) => s.cancelMove);
  const [dragOver, setDragOver] = useState(false);

  const visualDepth = Math.min(depth, MAX_VISUAL_DEPTH);
  const leftPad = visualDepth * INDENT + 6;

  return (
    <div className="relative">
      {/* Thread lines */}
      <div
        className="absolute top-0"
        style={{
          left: `${(visualDepth - 1) * INDENT + 6 + 4}px`,
          width: '1px',
          height: isLast ? '13px' : '100%',
          background: 'var(--border-subtle)',
        }}
      />
      <div
        className="absolute"
        style={{
          left: `${(visualDepth - 1) * INDENT + 6 + 4}px`,
          top: '12px',
          width: `${INDENT - 4}px`,
          height: '1px',
          background: 'var(--border-subtle)',
        }}
      />

      <div
        className="flex items-center h-[26px] tap-h"
        style={{
          paddingLeft: `${leftPad + 20}px`,
          background: movingNodeId ? 'rgba(91,140,223,0.18)' : dragOver ? 'rgba(91,140,223,0.1)' : 'transparent',
          cursor: movingNodeId ? 'pointer' : undefined,
        }}
        onClick={() => {
          if (!movingNodeId) return;
          moveNode(movingNodeId, parentId, true);
          cancelMove();
        }}
        onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = e.dataTransfer.types.includes('application/sinter-node') ? 'copy' : 'move'; setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setDragOver(false);
          const paletteData = e.dataTransfer.getData('application/sinter-node');
          if (paletteData) {
            try { addNodeFromData(parentId, JSON.parse(paletteData), { slot }); } catch {}
            return;
          }
          const sourceId = e.dataTransfer.getData('text/plain');
          if (sourceId) moveNode(sourceId, parentId, true);
        }}
      >
        <span
          className="text-[10px] px-1.5 py-0.5 rounded border border-dashed"
          style={{
            borderColor: dragOver ? 'var(--accent-blue)' : urgent ? 'rgba(212,90,90,0.5)' : 'var(--border-default)',
            color: urgent ? '#d45a5a' : 'var(--text-muted)',
            background: urgent ? 'rgba(212,90,90,0.06)' : 'transparent',
          }}
        >
          {movingNodeId ? 'move here' : slotLabel ? 'Needs ' + slotLabel : urgent ? '\u26A0 needs shape' : 'drop here'}
        </span>
      </div>
    </div>
  );
}
