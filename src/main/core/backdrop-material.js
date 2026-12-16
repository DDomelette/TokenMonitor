'use strict';

// 跟踪每个窗口实际使用的原生背景机制。Accent 与 backgroundMaterial 不能叠加；
// 更重要的是，普通主题不能无条件写入 backgroundMaterial='none'，否则 Windows
// 后续可能不再为同一窗口重建 Accent 模糊区，即使隐藏、延迟或 resize 也无效。
function createBackdropMaterialController(options) {
  const applyAccent = options.applyAccent;
  const clearAccent = options.clearAccent;
  const tintForTheme = options.tintForTheme;
  const accentApplied = new WeakSet();
  const officialApplied = new WeakSet();
  const officialReset = new WeakSet();

  function setOfficialMaterial(win, value) {
    try {
      win.setBackgroundMaterial(value);
      return true;
    } catch (_) {
      return false;
    }
  }

  function applyOfficial(win) {
    if (setOfficialMaterial(win, 'acrylic')) officialApplied.add(win);
  }

  function apply(win, theme, usesAccent) {
    if (!win || win.isDestroyed()) return;

    if (usesAccent) {
      // 曾经启用过官方材质的窗口，在清成 none 后不再贸然叠用 SWCA。
      // 继续走官方回退比“API 返回成功但画面仍是实色”更可靠。
      if (officialApplied.has(win) || officialReset.has(win)) {
        applyOfficial(win);
        return;
      }

      if (applyAccent(win, { argb: tintForTheme(theme) })) {
        accentApplied.add(win);
        return;
      }

      // 更新 tint 失败时，旧 Accent 可能仍然存在；先清掉再回退官方材质。
      if (accentApplied.has(win)) clearAccent(win);
      accentApplied.delete(win);
      applyOfficial(win);
      return;
    }

    // 普通主题只需关闭 Accent。只有官方回退确实处于活动状态时，才必须清掉
    // backgroundMaterial；从未使用官方回退的窗口绝不能无条件写入 none。
    if (accentApplied.has(win) && clearAccent(win)) accentApplied.delete(win);
    if (officialApplied.has(win) && setOfficialMaterial(win, 'none')) {
      officialApplied.delete(win);
      officialReset.add(win);
    }
  }

  return {
    apply,
    hasAccent(win) {
      return Boolean(win) && accentApplied.has(win);
    }
  };
}

module.exports = { createBackdropMaterialController };
