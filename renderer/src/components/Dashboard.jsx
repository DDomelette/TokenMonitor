// 仪表盘容器:gridstack 布局 + 注册组件渲染 + 编辑模式 + 布局持久化。
// grid 结构由 useMemo 冻结,避免与 gridstack DOM 冲突；组件差异由注册表声明。
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GridStack } from 'gridstack';
import { applyGridItemHeights, fitGridItemHeight, settleGridItemHeights } from '../grid/fit-height.js';
import { createResizeIsolatedEngine } from '../grid/resize-engine.js';
import { list as listComponents, get as getComponent } from '../grid/components.js';
import RegisteredWidgetBody from '../grid/widget-runtime.jsx';
import 'gridstack/dist/gridstack.min.css';
import { getSettings, on, send } from '../api.js';
import { useProviders } from '../store.js';
import {
  validateState,
  validateLayout,
  breakpointForWidth,
  constrainItemSize,
  userSizeAfterResize,
  heightModeAfterResize,
  nearestFreePosition
} from '../grid/policy.js';
import { mergeLayoutItems, visibleComponentIds } from '../grid/visibility.js';
import { ChartRangeToolbar } from './ChartRange.jsx';

const DashboardGridEngine = createResizeIsolatedEngine(GridStack);
const COMPONENTS = listComponents();
const USAGE_CHART_IDS = COMPONENTS.filter((component) => component.usesChartRange)
  .map((component) => component.id);

export default function Dashboard({ editing }) {
  const hostRef = useRef(null);
  const gridRef = useRef(null);
  const layoutRef = useRef(null);
  const fitRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [rebuildKey, setRebuildKey] = useState(0);
  const [settings, setSettings] = useState(null);
  const bpRef = useRef(breakpointForWidth(window.innerWidth));
  const providers = useProviders();
  const quotaSig = providers.map((p) => p.id).join(',');
  const quotaSigRef = useRef(quotaSig);
  const visibleIds = useMemo(
    () => new Set(visibleComponentIds(settings || {})),
    [settings]
  );
  const visibilitySignature = Array.from(visibleIds).sort().join(',');
  const visibilitySignatureRef = useRef(visibilitySignature);
  // 编辑模式镜像:自动撑高在编辑模式下必须停摆,否则 grid.update 会在
  // gridstack 拖拽缩放手势进行中改尺寸,破坏其内部拖拽状态导致"黏住鼠标"
  const editingRef = useRef(editing);
  editingRef.current = editing;

  // quota 数据源上线/下线时重建 grid,让对应板块出现/隐藏
  useEffect(() => {
    if (quotaSigRef.current !== quotaSig) {
      quotaSigRef.current = quotaSig;
      setRebuildKey((k) => k + 1);
    }
  }, [quotaSig]);

  // 首次设置读取与实时广播合并：先到者完成初始化，后续事件仅更新设置。
  // 实时事件先到时仍必须解除 ready，不能因丢弃慢快照而永久停留在加载态。
  useEffect(() => {
    let disposed = false;
    let initialized = false;
    let liveRevision = 0;
    const initialRevision = liveRevision;
    function applySettings(nextSettings, initialize) {
      if (disposed) return;
      const normalizedSettings = nextSettings || {};
      if (initialize) {
        layoutRef.current = validateState(normalizedSettings.layout, normalizedSettings);
        visibilitySignatureRef.current = visibleComponentIds(normalizedSettings).sort().join(',');
        initialized = true;
      }
      setSettings(normalizedSettings);
      if (initialize) setReady(true);
    }
    const unsubscribe = on('settings:loaded', (nextSettings) => {
      liveRevision += 1;
      applySettings(nextSettings, !initialized);
    });
    getSettings().catch(() => ({})).then((nextSettings) => {
      if (liveRevision === initialRevision) applySettings(nextSettings, !initialized);
    });
    return () => {
      disposed = true;
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!ready || visibilitySignatureRef.current === visibilitySignature) return;
    visibilitySignatureRef.current = visibilitySignature;
    setRebuildKey((k) => k + 1);
  }, [ready, visibilitySignature]);

  // 窗口宽度跨过断点(640)时重建 grid
  useEffect(() => {
    const onResize = () => {
      const bp = breakpointForWidth(window.innerWidth);
      if (bp !== bpRef.current) {
        bpRef.current = bp;
        setRebuildKey((k) => k + 1);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // grid 初始化/重建;change 时持久化布局。布局初始化必须在浏览器绘制前完成，
  // 否则重建时会先显示一帧未定位的裸 DOM，再突然吸附到 GridStack 位置。
  useLayoutEffect(() => {
    if (!ready || !hostRef.current) return;
    const host = hostRef.current;
    const bp = bpRef.current;
    const layout = layoutRef.current[bp];

    const grid = GridStack.init({
      column: layout.columns,
      cellHeight: 24,
      margin: 8,
      float: false,
      animate: true,
      staticGrid: !editing,
      engineClass: DashboardGridEngine,
      // 移动只认顶部拖拽柄:整个模块不再都是拖动区,抓边框缩放不会误触发移动
      draggable: { handle: '.module-drag-handle' },
      resizable: { handles: 'e, se, s, sw, w, nw, n, ne' }
    }, host);
    gridRef.current = grid;
    // 节点实际高度可能包含运行时内容撑高；用户尺寸和高度模式独立保存。
    host.querySelectorAll('.grid-stack-item').forEach((itemEl) => {
      const node = itemEl.gridstackNode;
      const baseItem = layout.items.find((item) => item.id === itemEl.getAttribute('gs-id'));
      if (node && baseItem) {
        node.userSize = { w: baseItem.w, h: baseItem.h };
        node.heightMode = baseItem.heightMode === 'manual' ? 'manual' : 'auto';
      }
    });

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
          ? root.scrollHeight + verticalPadding(content)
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
    fitRef.current = refitContent;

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

    const persistLayout = () => {
      const currentLayout = layoutRef.current[bp] || layout;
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
      const next = Object.assign({}, layoutRef.current, {
        [bp]: validateLayout(bp, { columns: currentLayout.columns, items: mergedItems })
      });
      layoutRef.current = next;
      send('settings:update', { key: 'layout', value: next });
    };
    const onChange = () => {
      if (!grid) return;
      scheduleFit();
      // 非编辑模式的 change 只可能来自运行时撑高，不得改写用户尺寸。
      if (!editingRef.current) return;
      persistLayout();
    };
    grid.on('change', onChange);

    /* ---- 自由缩放 + 碰撞隔离 ----
       手势中只更新当前节点；松手统一处理碰撞。高度手势进入手动模式并允许裁切，
       仅自动模式的组件在宽度变化后重新测高。 */
    let resizeSnapshot = null;
    const fitItemAfterResize = (id, autoHeight) => {
      if (fitRaf) cancelAnimationFrame(fitRaf);
      fitRaf = 0;
      fitAll = false;
      dirtyIds.clear();
      fittedHeights.delete(id);
      if (autoHeight) runFit(new Set([id]), true);
    };
    const restoreAutoHeight = (event) => {
      const handle = event.target.closest('.module-drag-handle');
      const itemEl = handle && handle.closest('.grid-stack-item');
      const node = itemEl && itemEl.gridstackNode;
      if (!node || node.heightMode !== 'manual') return;
      event.preventDefault();
      event.stopPropagation();
      node.heightMode = 'auto';
      fitItemAfterResize(node.id, true);
      persistLayout();
    };
    host.addEventListener('dblclick', restoreAutoHeight);
    grid.on('resizestart', (event, el) => {
      resizeSnapshot = {};
      host.querySelectorAll('.grid-stack-item').forEach((it) => {
        const n = it.gridstackNode;
        if (n) resizeSnapshot[n.id] = {
          x: n.x,
          y: n.y,
          w: n.w,
          h: n.h,
          heightMode: n.heightMode,
          userSize: n.userSize ? { w: n.userSize.w, h: n.userSize.h } : null
        };
      });
    });
    grid.on('resizestop', (event, el) => {
      const snapshot = resizeSnapshot;
      resizeSnapshot = null;
      const node = el.gridstackNode;
      if (!node) return;
      const start = snapshot && snapshot[node.id];
      const size = constrainItemSize(node.id, bp, node.w, node.h)
        || { w: node.w, h: node.h };
      const box = {
        x: Math.max(0, Math.min(node.x, layout.columns - size.w)),
        y: node.y,
        w: size.w,
        h: size.h
      };
      // 必须在任何 grid.update/change 之前更新，避免持久化事件读到旧的用户尺寸。
      node.heightMode = heightModeAfterResize(start, node);
      node.userSize = userSizeAfterResize(start, node, size);
      grid.batchUpdate();
      grid.update(el, box);
      const placed = [Object.assign({ id: node.id }, box)];
      const others = [];
      host.querySelectorAll('.grid-stack-item').forEach((it) => {
        if (it === el) return;
        const n = it.gridstackNode;
        const orig = snapshot && n && snapshot[n.id];
        if (n && orig) others.push({ el: it, node: n, orig: orig });
      });
      others.sort((a, b) => (a.orig.y - b.orig.y) || (a.orig.x - b.orig.x));
      others.forEach((entry) => {
        const candidate = {
          id: entry.node.id,
          x: entry.orig.x,
          y: entry.orig.y,
          w: entry.node.w,
          h: entry.node.h
        };
        const pos = nearestFreePosition(candidate, placed, layout.columns);
        if (pos.x !== entry.node.x || pos.y !== entry.node.y) {
          grid.update(entry.el, { x: pos.x, y: pos.y });
        }
        placed.push(pos);
      });
      grid.batchUpdate(false);
      fitItemAfterResize(node.id, node.heightMode !== 'manual');
      // 即使原生 change 早于 resizestop，也以最终用户尺寸再提交一次。
      persistLayout();
    });

    return () => {
      grid.off('change');
      host.removeEventListener('dblclick', restoreAutoHeight);
      fitObserver.disconnect();
      contentObserver.disconnect();
      window.removeEventListener('tokenmonitor:theme-applied', refitAllContent);
      if (fitRaf) cancelAnimationFrame(fitRaf);
      clearTimeout(fitRetry1);
      clearTimeout(fitRetry2);
      fitRef.current = null;
      grid.destroy(false);
      gridRef.current = null;
    };
  }, [ready, rebuildKey]);

  // 编辑模式:直接切换 staticGrid,不重建;编辑模式下关掉位移动画,
  // 否则缩放时下方模块的跟随动画持续改变容器高度,页面滚动条会乱跳
  useLayoutEffect(() => {
    if (gridRef.current) {
      gridRef.current.setStatic(!editing);
      gridRef.current.setAnimation(!editing);
    }
    // 退出编辑时在浏览器绘制前完成测高，避免先展示一帧被压小的内容。
    if (!editing && fitRef.current) fitRef.current(null, { immediate: true });
  }, [editing]);

  const onWidgetContentChange = useCallback((id) => {
    if (fitRef.current) fitRef.current(id);
  }, []);

  // 布局冻结:仅随 ready/rebuildKey 重建,避免 React 重渲染与 gridstack DOM 冲突
  // 设置关闭或 quota 数据源缺失的板块不渲染 DOM,但完整布局记录始终保留。
  const gridChildren = useMemo(() => {
    if (!ready) return null;
    const layout = layoutRef.current[bpRef.current];
    return layout.items
      .filter((item) => visibleIds.has(item.id))
      .filter((item) => {
        const component = getComponent(item.id);
        return !component.requiresProvider
          || providers.some((provider) => provider.id === component.providerId);
      })
      .map((item) => {
        const component = getComponent(item.id);
        const resizeMin = component.resizeMinSize || component.minSize;
        return (
          <section
            key={item.id}
            className={'component-wrapper grid-stack-item ' + component.itemClass}
            data-component-id={item.id}
            gs-id={item.id}
            gs-x={item.x}
            gs-y={item.y}
            gs-w={item.w}
            gs-h={item.h}
            gs-min-w={resizeMin.w}
            gs-min-h={resizeMin.h}
          >
            <div
              className="module-drag-handle"
              aria-hidden="true"
              title="拖动移动；双击恢复内容自动适配"
            />
            <div
              className={'grid-stack-item-content component-surface ' + component.surfaceClass}
              style={component.minBodyHeight
                ? { '--component-min-body-height': component.minBodyHeight + 'px' }
                : undefined}
            >
              {component.showTitle ? <div className="component-title">{component.label}</div> : null}
              <div className={'component-' + component.sizing + '-content'}>
                <RegisteredWidgetBody id={item.id} onContentChange={onWidgetContentChange} />
              </div>
            </div>
          </section>
        );
      });
  }, [ready, rebuildKey, onWidgetContentChange]);

  if (!ready) {
    return <div className="content"><div className="placeholder">加载中…</div></div>;
  }

  return (
    <div className="content">
      {USAGE_CHART_IDS.some((id) => visibleIds.has(id)) ? <ChartRangeToolbar /> : null}
      <div key={rebuildKey} className={'grid-stack' + (editing ? ' editing' : '')} ref={hostRef}>
        {gridChildren}
      </div>
    </div>
  );
}
