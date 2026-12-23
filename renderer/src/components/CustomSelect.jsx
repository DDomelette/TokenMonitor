// 主题化下拉:与设置页 custom-select 同款(圆角触发器 + 主题色菜单),
// 替代原生 <select>——原生展开列表由 OS 渲染,透明/暗色窗口里是直角白底。
// 菜单 portal 到 document.body:留在卡片内会被卡片的 overflow:hidden 裁剪,
// 且 backdrop-filter 会使 fixed 以卡片为包含块(同 heatmap tooltip 的坑)。
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { resolveVerticalFlip, clampToWindow } from '../lib/floating-layer.js';

export default function CustomSelect({ value, options, onChange, ariaLabel, compactLabels }) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState(null);
  const rootRef = useRef(null);
  const menuRef = useRef(null);

  useEffect(() => {
    if (open) {
      const menu = menuRef.current;
      const selected = menu?.querySelector('[aria-selected="true"]') || menu?.firstElementChild;
      selected?.focus();
    }
  }, [open]);

  function focusTrigger() {
    rootRef.current?.querySelector('button')?.focus({ preventScroll: true });
  }

  // 打开时监听外部点击/Escape/滚动/窗口变化收起
  useEffect(() => {
    if (!open) return undefined;
    const close = () => setOpen(false);
    const onDocMouseDown = (e) => {
      const inTrigger = rootRef.current && rootRef.current.contains(e.target);
      const inMenu = menuRef.current && menuRef.current.contains(e.target);
      if (!inTrigger && !inMenu) close();
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        close();
        focusTrigger();
      }
    };
    const onScroll = (e) => {
      if (e.target !== menuRef.current) close();
    };
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    // 菜单是 fixed 定位,触发器随滚动/缩放移动后菜单会脱节,直接收起
    window.addEventListener('resize', close);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  function toggle() {
    if (!open && rootRef.current) {
      const rect = rootRef.current.getBoundingClientRect();
      const menuHeight = options.length * 26 + 10;
      // 窗口内下方空间不足且上方更宽敞时向上展开(判定收敛到 floating-layer)
      const below = resolveVerticalFlip(rect, menuHeight, { gap: 4, margin: 0 }).below;
      // 水平方向钳制进窗口:触发器贴近右缘时,菜单(最小 88px)不得溢出窗口
      const width = Math.max(rect.width, 88);
      const left = clampToWindow(rect.left, 0, width, 0).x;
      setMenuPos({
        left: left,
        width: width,
        maxHeight: Math.max(0, (below ? window.innerHeight - rect.bottom : rect.top) - 8),
        top: below ? rect.bottom + 4 : null,
        bottom: below ? null : window.innerHeight - rect.top + 4,
        below: below
      });
    }
    setOpen(!open);
  }

  function pick(v) {
    setOpen(false);
    focusTrigger();
    onChange(v);
  }

  const current = options.find(([v]) => String(v) === String(value));
  return (
    <div ref={rootRef} className={'themed-select' + (open ? ' open' : '')}>
      <button
        type="button"
        className="themed-select-trigger"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (!open) toggle();
          }
        }}
        onClick={toggle}
      >
        <span className="themed-select-label">
          <span className="themed-select-label-full">{current ? current[1] : String(value)}</span>
          {compactLabels ? (
            <span className="themed-select-label-compact" aria-hidden="true">
              {compactLabels[current ? current[0] : value] || (current ? current[1] : String(value))}
            </span>
          ) : null}
        </span>
        <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
          <path d="M2.5 4.5L6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && menuPos
        ? createPortal(
            <div
              ref={menuRef}
              className={'themed-select-menu' + (menuPos.below ? '' : ' drop-up')}
              role="listbox"
              aria-label={ariaLabel}
              onKeyDown={(event) => {
                const menu = menuRef.current;
                const target = event.target;
                const next = {
                  ArrowDown: target.nextElementSibling || menu.firstElementChild,
                  ArrowUp: target.previousElementSibling || menu.lastElementChild,
                  Home: menu.firstElementChild,
                  End: menu.lastElementChild
                }[event.key];
                if (next) {
                  event.preventDefault();
                  next.focus();
                } else if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  target.click();
                }
              }}
              style={{
                left: menuPos.left,
                width: menuPos.width,
                maxHeight: menuPos.maxHeight,
                top: menuPos.top === null ? 'auto' : menuPos.top,
                bottom: menuPos.bottom === null ? 'auto' : menuPos.bottom
              }}
            >
              {options.map(([v, label]) => (
                <div
                  key={v}
                  role="option"
                  tabIndex={-1}
                  aria-selected={String(v) === String(value)}
                  className={'themed-select-option' + (String(v) === String(value) ? ' selected' : '')}
                  onClick={() => pick(v)}
                >
                  {label}
                </div>
              ))}
            </div>,
            document.body
          )
        : null}
    </div>
  );
}
