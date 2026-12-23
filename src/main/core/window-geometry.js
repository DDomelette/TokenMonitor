const { NORMAL_MIN_WIDTH, NORMAL_MIN_HEIGHT } = require('./mini-mode');
const { clampToWorkArea, pickWorkArea } = require('./edge-dock');

// Electron 的 bounds 和 workArea 都已是设备无关像素，混合缩放时无需再次乘 scaleFactor。
function fitBounds(bounds, displays) {
  const positioned = Number.isFinite(bounds.x) && Number.isFinite(bounds.y);
  const area = positioned ? pickWorkArea(bounds, displays) : displays[0]?.workArea;
  if (!area) return bounds;
  if (positioned) return clampToWorkArea(bounds, area);
  return { width: Math.min(bounds.width, area.width), height: Math.min(bounds.height, area.height) };
}

function createWindowGeometry({ screen, store, getMainWindow, getMiniMode, getEdgeDock }) {
  let savedNormal;
  let savedMini;
  function rememberBounds(settings) {
    savedNormal = settings;
    savedMini = settings?.miniBounds;
  }

  function unchanged(previous, next) {
    return previous && ['x', 'y', 'width', 'height'].every(key => previous[key] === next[key]);
  }

  const fitToDisplay = bounds => fitBounds(bounds, screen.getAllDisplays());

  function getWinBounds() {
    const win = store.get('window') || {};
    rememberBounds(win);
    return fitToDisplay({
      x: win.x,
      y: win.y,
      width: Math.max(NORMAL_MIN_WIDTH, Math.min(2400, Number(win.width) || 420)),
      height: Math.max(NORMAL_MIN_HEIGHT, Math.min(1600, Number(win.height) || 680))
    });
  }

  function recoverWindow() {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
    const dock = getEdgeDock();
    const meta = dock?.getDockMeta();
    if (meta && dock.restoreDock(meta, screen.getAllDisplays())) return;
    const bounds = win.getBounds();
    const next = fitToDisplay(bounds);
    if (Object.keys(next).some(key => next[key] !== bounds[key])) win.setBounds(next);
  }

  function watchDisplays() {
    let timer;
    const update = () => {
      clearTimeout(timer);
      timer = setTimeout(recoverWindow, 150);
    };
    screen.on('display-removed', update);
    screen.on('display-metrics-changed', update);
    return () => {
      clearTimeout(timer);
      screen.removeListener('display-removed', update);
      screen.removeListener('display-metrics-changed', update);
    };
  }

  function persistMainWindowBounds() {
    const mainWindow = getMainWindow();
    const miniMode = getMiniMode();
    const edgeDock = getEdgeDock();
    if (!mainWindow || mainWindow.isDestroyed()) return null;

    // 迷你模式:位置尺寸单独记忆到 miniBounds,正常模式 bounds 不被迷你窗口覆盖
    if (miniMode && miniMode.isActive()) {
      var mini = mainWindow.getBounds();
      // 进入迷你的过渡期内,setBounds 是异步的:回声 move 可能在 miniMode 已置真时
      // 读到尚未缩小的正常尺寸,这种写入要丢弃(只接受迷你量级的尺寸)
      const size = miniMode.getSize();
      if (Math.abs(mini.width - size.width) <= 2 && Math.abs(mini.height - size.height) <= 2) {
        const dock = edgeDock?.getDockMeta();
        const expanded = dock ? dock.expandedBounds : mini;
        if (!unchanged(savedMini, expanded)) {
          store.set('window.miniBounds', expanded);
          savedMini = { ...expanded };
        }
      }
      return null;
    }

    // 停靠中(含已收起)持久化展开可见 bounds,隐藏坐标永不落盘(issue #170)
    var meta = edgeDock && edgeDock.getDockMeta();
    var bounds = meta ? { x: meta.expandedBounds.x, y: meta.expandedBounds.y, width: meta.expandedBounds.width, height: meta.expandedBounds.height } : mainWindow.getBounds();

    // 退出迷你的过渡期回声:miniMode 已置假但窗口还没恢复,迷你尺寸不得写入正常档
    // (正常窗口最小 380×200,不可能合法地小于迷你尺寸)
    if (!meta && bounds.width < NORMAL_MIN_WIDTH) return null;

    if (unchanged(savedNormal, bounds)) return bounds;
    store.set({
      'window.width': bounds.width,
      'window.height': bounds.height,
      'window.x': bounds.x,
      'window.y': bounds.y
    });

    savedNormal = { ...bounds };
    return bounds;
  }

  function normalizeMainBounds(bounds) {
    const current = getMainWindow().getBounds();

    function finite(value, fallback) {
      var num = Number(value);
      return Number.isFinite(num) ? Math.round(num) : fallback;
    }

    function clamp(value, min, max) {
      if (value < min) return min;
      if (value > max) return max;
      return value;
    }

    var width = clamp(finite(bounds && bounds.width, current.width), 380, 2400);
    var height = clamp(finite(bounds && bounds.height, current.height), 200, 1600);
    var edge = bounds && typeof bounds.edge === 'string' ? bounds.edge : '';
    var x = current.x;
    var y = current.y;

    if (edge.indexOf('w') !== -1) {
      x = current.x + current.width - width;
    } else if (!edge) {
      x = finite(bounds && bounds.x, current.x);
    }

    if (edge.indexOf('n') !== -1) {
      y = current.y + current.height - height;
    } else if (!edge) {
      y = finite(bounds && bounds.y, current.y);
    }

    return {
      x: x,
      y: y,
      width: width,
      height: height
    };
  }

  return { getWinBounds, rememberBounds, fitToDisplay, normalizeMainBounds, persistMainWindowBounds, watchDisplays, recoverWindow };
}

module.exports = { createWindowGeometry, fitBounds };
