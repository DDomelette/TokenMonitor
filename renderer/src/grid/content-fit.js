import { applyGridItemHeights, fitGridItemHeight, settleGridItemHeights } from './fit-height.js';
import { get as getComponent } from './components.js';

// 一次 GridStack 生命周期对应一组观察器和测量缓存，销毁后不能再回写新网格。
export function createContentFit({ host, grid, bp, layoutRef, editingRef }) {
  /* ---- 内容驱动安全高度 ----
     普通组件测量完整自然内容层；图表测量自然头部 + 带最小高度的弹性绘图区。
     手动高度由用户明确覆盖，允许裁切；自动模式仍按内容增长或缩回。
     ResizeObserver 只标记内容真正变化的组件，同帧集中读取后再统一更新 GridStack。 */
  let fitRaf = 0;
  let fitAll = false;
  const fittedHeights = new Map();
  const dirtyIds = new Set();
  const measurementRoot = (content, component) => (
    component.sizing === 'flexible'
      ? content.querySelector('.usage-chart-frame')
      : content.querySelector(':scope > .component-intrinsic-content')
  );
  const verticalPadding = (element) => {
    const style = window.getComputedStyle(element);
    return (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  };
  // flex 绘图区会吃掉所有剩余空间，读取 frame.scrollHeight 会把画布的取整误差
  // 当成溢出，每次换主题都可能再加一行。用标题、图例和绘图区最小高度求真实下限。
  const chartHeight = frame => {
    const chrome = frame.querySelector(':scope > .usage-chart-chrome');
    const body = frame.querySelector(':scope > .usage-chart-body');
    if (!chrome || !body) return frame.scrollHeight;
    const minimum = parseFloat(window.getComputedStyle(body).minHeight) || 0;
    return Math.ceil(chrome.getBoundingClientRect().height + minimum);
  };
  const measureItems = (onlyIds) => {
    const cell = grid.getCellHeight(true);
    if (!cell) return [];
    const baseItems = (layoutRef.current[bp] && layoutRef.current[bp].items) || [];
    const updates = [];
    host.querySelectorAll('.grid-stack-item').forEach((itemEl) => {
      const id = itemEl.getAttribute('gs-id');
      if (onlyIds && !onlyIds.has(id)) return;
      const component = getComponent(id);
      if (!component || !component.sizing) return;
      const node = itemEl.gridstackNode;
      // 手动尺寸是用户覆盖，不能在松手、退出编辑或数据刷新时被自动撑高。
      if (!node || node.heightMode === 'manual') return;
      const content = itemEl.querySelector('.grid-stack-item-content');
      const root = content && measurementRoot(content, component);
      if (!content || !root) return;
      const cur = node.h || parseInt(itemEl.getAttribute('gs-h'), 10);
      const pad = itemEl.clientHeight - content.clientHeight;
      const baseItem = baseItems.find((it) => it.id === id);
      const userHeight = node.userSize && node.userSize.h;
      const base = Math.max(
        userHeight || (baseItem && baseItem.h) || 1,
        component.minSize.h
      );
      // 图表的装饰位于 frame 外；只测 frame，再补回卡片自身的垂直内边距。
      const scrollHeight = component.sizing === 'flexible'
        ? chartHeight(root) + verticalPadding(content)
        : content.scrollHeight;
      const target = fitGridItemHeight({
        base,
        cell,
        padding: pad,
        scrollHeight,
        clientHeight: content.clientHeight,
        retainedHeight: fittedHeights.get(id)
      });
      if (scrollHeight > content.clientHeight + 1) fittedHeights.set(id, target);
      else if (target === base) fittedHeights.delete(id);
      if (target !== cur) updates.push({ itemEl, h: target, cur });
    });
    return updates;
  };
  const runFit = (ids, force = false) => {
    // 手势进行中绝不介入；resizestop 可显式 force，一次性结算安全高度。
    if (editingRef.current && !force) return;
    settleGridItemHeights(
      () => measureItems(ids),
      (updates) => applyGridItemHeights(grid, host, updates)
    );
  };
  const scheduleFit = (id) => {
    if (id) dirtyIds.add(id);
    else fitAll = true;
    if (fitRaf) return;
    fitRaf = requestAnimationFrame(() => {
      fitRaf = 0;
      const ids = fitAll ? null : new Set(dirtyIds);
      fitAll = false;
      dirtyIds.clear();
      runFit(ids);
    });
  };
  const refitContent = (id, options) => {
    // 单卡内容变化只失效自己的测高记忆；主题、退出编辑等全量场景不传 id。
    if (id) fittedHeights.delete(id);
    else fittedHeights.clear();
    if (options && options.immediate) {
      if (fitRaf) cancelAnimationFrame(fitRaf);
      fitRaf = 0;
      fitAll = false;
      dirtyIds.clear();
      runFit(null);
      return;
    }
    scheduleFit(id);
  };
  const refitAllContent = () => refitContent();

  // 自然内容层与图表 chrome 都是非压缩区域，尺寸变化能真实反映内容换行或增减。
  const observedTargets = new Map();
  const contentObserver = new ResizeObserver((entries) => {
    const changed = new Set();
    entries.forEach((entry) => {
      const id = observedTargets.get(entry.target);
      if (id) changed.add(id);
    });
    changed.forEach((id) => refitContent(id));
  });
  host.querySelectorAll('.grid-stack-item').forEach((itemEl) => {
    const component = getComponent(itemEl.getAttribute('gs-id'));
    const content = itemEl.querySelector('.grid-stack-item-content');
    if (!component || !content || !component.sizing) return;
    const root = measurementRoot(content, component);
    const target = component.sizing === 'flexible'
      ? root && root.querySelector(':scope > .usage-chart-chrome')
      : root;
    if (!target) return;
    observedTargets.set(target, component.id);
    contentObserver.observe(target);
  });

  // 自动撑高只改变 host 高度，不应因此清空测高记忆或触发全量重测。
  let lastFitWidth = host.clientWidth;
  const fitObserver = new ResizeObserver(() => {
    const width = host.clientWidth;
    if (width === lastFitWidth) return;
    lastFitWidth = width;
    fittedHeights.clear();
    scheduleFit();
  });
  fitObserver.observe(host);
  window.addEventListener('tokenmonitor:theme-applied', refitAllContent);
  const fitRetry1 = setTimeout(() => scheduleFit(), 600);
  const fitRetry2 = setTimeout(() => scheduleFit(), 1800);
  scheduleFit();

  const fitItemAfterResize = (id, autoHeight) => {
    if (fitRaf) cancelAnimationFrame(fitRaf);
    fitRaf = 0;
    fitAll = false;
    dirtyIds.clear();
    fittedHeights.delete(id);
    if (autoHeight) runFit(new Set([id]), true);
  };
  function dispose() {
    fitObserver.disconnect();
    contentObserver.disconnect();
    window.removeEventListener('tokenmonitor:theme-applied', refitAllContent);
    if (fitRaf) cancelAnimationFrame(fitRaf);
    clearTimeout(fitRetry1);
    clearTimeout(fitRetry2);
  }
  return { scheduleFit, refitContent, fitItemAfterResize, dispose };
}
