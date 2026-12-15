// 缩放只更新当前节点；碰撞与吸附由 Dashboard 在 resizestop 统一结算。
// 普通拖拽仍走 GridStack 原生 moveNodeCheck，因此换位、碰撞和推动行为不变。
export function applyIsolatedResize(engine, node, options) {
  if (!engine.changedPosConstrain(node, options)) return false;

  const next = Object.assign({}, node, {
    x: Number.isFinite(options.x) ? options.x : node.x,
    y: Number.isFinite(options.y) ? options.y : node.y,
    w: options.w,
    h: options.h
  });
  engine.nodeBoundFix(next, true);

  const keys = ['x', 'y', 'w', 'h'];
  const changed = keys.some((key) => node[key] !== next[key]);
  if (!changed) return false;

  keys.forEach((key) => { node[key] = next[key]; });
  node._dirty = true;
  engine._notify();
  return true;
}

// GridStack 负责列边界和注册表最小尺寸；预设不再充当最大尺寸限制。

export function createResizeIsolatedEngine(GridStack) {
  return class ResizeIsolatedEngine extends GridStack.Engine {
    moveNodeCheck(node, options) {
      if (options && options.resizing) {
        return applyIsolatedResize(this, node, options);
      }
      return super.moveNodeCheck(node, options);
    }
  };
}
