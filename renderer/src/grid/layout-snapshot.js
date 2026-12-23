import { mergeLayoutItems } from './visibility.js';
import { validateLayout } from './policy.js';

// 只保存用户设置的尺寸，隐藏组件仍然保留原布局。
export function snapshotLayout({ grid, host, state, bp }) {
  const currentLayout = state[bp];
  const saved = grid.save(false);
  const nodes = new Map();
  host.querySelectorAll('.grid-stack-item').forEach((itemEl) => {
    if (itemEl.gridstackNode) nodes.set(itemEl.gridstackNode.id, itemEl.gridstackNode);
  });
  const items = (saved || []).map((item) => {
    const node = nodes.get(item.id);
    const userSize = node && node.userSize;
    const savedItem = {
      id: item.id,
      x: item.x,
      y: item.y,
      w: userSize ? userSize.w : item.w,
      h: userSize ? userSize.h : item.h
    };
    if (node && node.heightMode === 'manual') savedItem.heightMode = 'manual';
    return savedItem;
  });
  const mergedItems = mergeLayoutItems(currentLayout.items, items);
  const next = Object.assign({}, state, {
    [bp]: validateLayout(bp, { columns: currentLayout.columns, items: mergedItems })
  });
  return next;
}
