import React, { useEffect, useState } from 'react';
import TitleBar from './components/TitleBar.jsx';
import StatusBar from './components/StatusBar.jsx';
import LoadBoundary from './components/LoadBoundary.jsx';
import { ChartRangeProvider } from './components/ChartRange.jsx';
import MiniView from './components/MiniView.jsx';
import { initProviders } from './store.js';
import { getSettings, on, send } from './api.js';
import { installSettingsOpenBridge } from './settings-bridge.js';
import { installThemeSync } from './theme-sync.js';
import { installLayoutLockSync } from './layout-lock.js';
import { installLayoutResetSync } from './layout-reset-sync.js';

const Dashboard = React.lazy(() => import('./components/Dashboard.jsx'));

initProviders();

function readMiniMode(settings) {
  return !!(settings && settings.window && settings.window.miniMode === true);
}

export default function App() {
  const [editing, setEditing] = useState(false);
  const [layoutLocked, setLayoutLocked] = useState(true);
  const [dashboardGeneration, setDashboardGeneration] = useState(0);
  const [miniMode, setMiniMode] = useState(null);
  const [settingsError, setSettingsError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // 先订阅实时广播，再读取启动快照；慢响应不能覆盖已经到达的新状态。
  useEffect(() => {
    let active = true;
    let liveRevision = 0;
    const initialRevision = liveRevision;
    const off = on('settings:loaded', (s) => {
      if (!active) return;
      liveRevision += 1;
      setMiniMode(readMiniMode(s));
    });
    getSettings().then((s) => {
      if (active && liveRevision === initialRevision) setMiniMode(readMiniMode(s));
    }).catch(() => {
      if (active && liveRevision === initialRevision) setSettingsError(true);
    });
    return () => {
      active = false;
      if (typeof off === 'function') off();
    };
  }, [attempt]);

  useEffect(() => installSettingsOpenBridge(on, send), []);

  useEffect(() => installThemeSync({
    getSettings,
    on,
    mediaQuery: window.matchMedia('(prefers-color-scheme: dark)'),
    root: document.documentElement,
    body: document.body,
    onWindowFocusState: (cb) => on('window:focus-state', cb),
    dispatchThemeApplied: (theme) => window.dispatchEvent(
      new CustomEvent('tokenmonitor:theme-applied', { detail: { theme } })
    )
  }), [attempt]);

  useEffect(() => installLayoutLockSync({
    getSettings,
    on,
    onChange: setLayoutLocked
  }), [attempt]);

  useEffect(() => installLayoutResetSync({
    getSettings,
    on,
    onReset: () => setDashboardGeneration((generation) => generation + 1)
  }), [attempt]);

  useEffect(() => {
    if (layoutLocked) setEditing(false);
  }, [layoutLocked]);

  // ctrl + 滚轮缩放(与旧版 app.js 行为一致):走主进程 zoom factor
  // 迷你模式禁用(主进程侧同样有守卫)
  useEffect(() => {
    const onWheel = (e) => {
      if (e.ctrlKey && !miniMode) {
        e.preventDefault();
        send('zoom:change', { delta: e.deltaY < 0 ? 0.1 : -0.1 });
      }
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, [miniMode]);

  const effectiveEditing = editing && !layoutLocked;
  const onToggleLayoutEdit = () => {
    if (!layoutLocked) setEditing((current) => !current);
  };

  if (miniMode === null) {
    return (
      <div id="app" className="startup-state" role={settingsError ? 'alert' : 'status'}>
        {settingsError ? (
          <>读取设置失败 <button onClick={() => {
            setSettingsError(false);
            setAttempt(n => n + 1);
          }}>重试</button></>
        ) : '正在读取设置…'}
      </div>
    );
  }

  // 迷你模式无标题栏(双击微缩窗口或托盘菜单恢复);key 切换触发淡入过渡,
  // 遮住窗口缩放与内容重排之间的一帧闪烁
  return (
    <div id="app" className={miniMode ? 'app-mini' : ''}>
      {!miniMode ? (
        <TitleBar
          editing={effectiveEditing}
          layoutLocked={layoutLocked}
          onToggleLayoutEdit={onToggleLayoutEdit}
        />
      ) : null}
      <div className="app-content" key={miniMode ? 'mini' : 'full'}>
        {miniMode
          ? <MiniView />
          : (
            <>
              <ChartRangeProvider>
                <LoadBoundary>
                  <React.Suspense fallback={<div className="startup-state" role="status">正在加载仪表盘…</div>}>
                    <Dashboard key={dashboardGeneration} editing={effectiveEditing} />
                  </React.Suspense>
                </LoadBoundary>
              </ChartRangeProvider>
              <StatusBar />
            </>
          )}
      </div>
    </div>
  );
}
