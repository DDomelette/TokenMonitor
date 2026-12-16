'use strict';

const HIDDEN_SETTLE_MS = 60;
const REVEAL_SETTLE_MS = 40;

// Windows 对可见窗口直接重设 Accent 时可能沿用旧的合成状态。
// 可见窗口必须先隐藏，等 DWM 实际处理隐藏后再设置材质，最后延迟恢复显示。
// 每个窗口的待执行任务独立且可取消，连续主题切换不会提交过期材质或抢先显示。
function createBackdropTransitionManager(options = {}) {
  const schedule = options.setTimeout || setTimeout;
  const cancelSchedule = options.clearTimeout || clearTimeout;
  const hiddenDelay = Number.isFinite(options.hiddenDelay) ? options.hiddenDelay : HIDDEN_SETTLE_MS;
  const revealDelay = Number.isFinite(options.revealDelay) ? options.revealDelay : REVEAL_SETTLE_MS;
  const appliedThemes = new WeakMap();
  const pendingByWindow = new WeakMap();

  function cancelPending(win) {
    const pending = pendingByWindow.get(win);
    if (!pending) return;
    if (pending.applyTimer !== null) cancelSchedule(pending.applyTimer);
    if (pending.revealTimer !== null) cancelSchedule(pending.revealTimer);
    pendingByWindow.delete(win);
  }

  function reveal(win, pending) {
    if (pendingByWindow.get(win) !== pending) return;
    pendingByWindow.delete(win);
    if (win.isDestroyed()) return;
    if (pending.wasFocused || typeof win.showInactive !== 'function') win.show();
    else win.showInactive();
  }

  function commit(win, pending) {
    if (pendingByWindow.get(win) !== pending) return;
    pending.applyTimer = null;
    if (win.isDestroyed()) {
      pendingByWindow.delete(win);
      return;
    }
    try {
      pending.applyNative();
      appliedThemes.set(win, pending.theme);
    } finally {
      if (!pending.refreshVisible) {
        pendingByWindow.delete(win);
        return;
      }
      pending.revealTimer = schedule(() => reveal(win, pending), revealDelay);
    }
  }

  function apply(win, theme, applyNative) {
    if (!win || win.isDestroyed() || typeof applyNative !== 'function') return false;

    const previousPending = pendingByWindow.get(win);
    if (previousPending && previousPending.theme === theme) return true;
    const previousTheme = appliedThemes.get(win);
    if (!previousPending && previousTheme === theme) return true;

    // 若上一次切换已把窗口隐藏，即使当前 isVisible() 为 false，下一次切换仍须
    // 继承“完成后恢复显示”，否则快速切回原主题会把窗口永久留在隐藏状态。
    const refreshVisible = previousPending
      ? previousPending.refreshVisible
      : previousTheme !== undefined && win.isVisible();
    const wasFocused = previousPending
      ? previousPending.wasFocused
      : refreshVisible && win.isFocused();
    cancelPending(win);
    if (win.isDestroyed()) return false;

    const pending = {
      theme,
      applyNative,
      refreshVisible,
      wasFocused,
      applyTimer: null,
      revealTimer: null
    };
    pendingByWindow.set(win, pending);
    if (refreshVisible) {
      // 隐藏状态尚未提交新材质时，重复 hide 只会制造冗余合成通知；
      // 若旧材质已提交，则再次隐藏以确保 DWM 为下一种材质重建合成状态。
      if (!previousPending || previousPending.applyTimer === null) win.hide();
      pending.applyTimer = schedule(() => commit(win, pending), hiddenDelay);
    } else {
      // 新建或本已隐藏的窗口无需再隐显，也不应主动显示。
      commit(win, pending);
    }
    return true;
  }

  return {
    apply,
    cancel: cancelPending
  };
}

module.exports = {
  HIDDEN_SETTLE_MS,
  REVEAL_SETTLE_MS,
  createBackdropTransitionManager
};
