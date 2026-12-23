// 仪表盘容器:gridstack 布局 + 注册组件渲染 + 编辑模式 + 布局持久化。
// grid 结构由 useMemo 冻结,避免与 gridstack DOM 冲突；组件差异由注册表声明。
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GridStack } from 'gridstack';
import { createContentFit } from '../grid/content-fit.js';
import { snapshotLayout } from '../grid/layout-snapshot.js';
import QueryError from './QueryError.jsx';
import { createResizeIsolatedEngine } from '../grid/resize-engine.js';
import { list as listComponents, get as getComponent } from '../grid/components.js';
import RegisteredWidgetBody from '../grid/widget-runtime.jsx';
import { getSettings, on, saveSetting } from '../api.js';
import { useProviders } from '../store.js';
import {
  validateState,
  breakpointForWidth,
  constrainItemSize,
  userSizeAfterResize,
  heightModeAfterResize,
  nearestFreePosition
} from '../grid/policy.js';
import { visibleComponentIds } from '../grid/visibility.js';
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
  const [saveFailed, setSaveFailed] = useState(false);
  const saveVersion = useRef(0);
  const saveLayout = useCallback(async next => {
    const version = ++saveVersion.current;
    setSaveFailed(false);
    try {
      await saveSetting('layout', next);
    } catch (_) {
      if (version === saveVersion.current) setSaveFailed(true);
    }
  }, []);
  const [ready, setReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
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
    getSettings().then((nextSettings) => {
      if (liveRevision === initialRevision) applySettings(nextSettings, !initialized);
    }).catch(() => {
      if (!disposed && liveRevision === initialRevision) setLoadFailed(true);
    });
    return () => {
      disposed = true;
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [attempt]);

  useEffect(() => {
    if (!ready || visibilitySignatureRef.current === visibilitySignature) return;
    visibilitySignatureRef.current = visibilitySignature;
    setRebuildKey((k) => k + 1);
  }, [ready, visibilitySignature]);

  // 窗口宽度跨过断点(640)时重建 grid
  useEffect(() => {
    let settleTimer;
    const onResize = () => {
      clearTimeout(settleTimer);
      const bp = breakpointForWidth(window.innerWidth);
      if (bp !== bpRef.current) {
        bpRef.current = bp;
        setRebuildKey((k) => k + 1);
        return;
      }
      // 同一断点内改变缩放倍数时，视口外的 ResizeObserver 可能延迟到滚动才触发。
      settleTimer = setTimeout(() => fitRef.current?.(null, { immediate: true }), 150);
    };
    window.addEventListener('resize', onResize);
    return () => {
      clearTimeout(settleTimer);
      window.removeEventListener('resize', onResize);
    };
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

    const fit = createContentFit({ host, grid, bp, layoutRef, editingRef });
    const { scheduleFit, fitItemAfterResize } = fit;
    fitRef.current = fit.refitContent;
    const persistLayout = () => {
      const next = snapshotLayout({ grid, host, state: layoutRef.current, bp });
      if (JSON.stringify(next[bp]) === JSON.stringify(layoutRef.current[bp])) return;
      layoutRef.current = next;
      saveLayout(next);
    };
    let resizeSnapshot = null;
    const onChange = () => {
      if (!grid) return;
      scheduleFit();
      // 非编辑模式的 change 只可能来自运行时撑高，不得改写用户尺寸。
      if (!editingRef.current || resizeSnapshot) return;
      persistLayout();
    };
    grid.on('change', onChange);

    /* ---- 自由缩放 + 碰撞隔离 ----
       手势中只更新当前节点；松手统一处理碰撞。高度手势进入手动模式并允许裁切，
       仅自动模式的组件在宽度变化后重新测高。 */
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
      fit.dispose();
      fitRef.current = null;
      grid.destroy(false);
      gridRef.current = null;
    };
  }, [ready, rebuildKey, saveLayout]);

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
    return (
      <div className="content">
        {loadFailed
          ? <QueryError error message="布局读取失败" onRetry={() => {
              setLoadFailed(false);
              setAttempt(value => value + 1);
            }} />
          : <div className="placeholder" role="status">加载中…</div>}
      </div>
    );
  }

  return (
    <div className="content">
      <QueryError error={saveFailed} message="布局未保存" onRetry={() => saveLayout(layoutRef.current)} />
      {USAGE_CHART_IDS.some((id) => visibleIds.has(id)) ? <ChartRangeToolbar /> : null}
      <div key={rebuildKey} className={'grid-stack' + (editing ? ' editing' : '')} ref={hostRef}>
        {gridChildren}
      </div>
    </div>
  );
}
