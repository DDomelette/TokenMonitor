// 状态栏:展示 provider 快照中的成功时间、当前错误和陈旧状态。
import React, { useEffect, useMemo, useState } from 'react';
import { useProviders, useProviderLoadState, refreshProviders } from '../store.js';
import { summarizeProviderHealth } from '../provider-health.mjs';
import { SHEN } from '../shen-assets.js';

function formatRefresh(lastFetchedAt, now) {
  if (!Number.isFinite(lastFetchedAt)) return '--';
  const elapsed = Math.max(0, Math.floor((now - lastFetchedAt) / 60000));
  if (elapsed === 0) return '刚刚刷新';
  // 超过 1 小时还显示 "90 分钟前" 不直观,切换为小时粒度
  if (elapsed >= 60) return Math.floor(elapsed / 60) + ' 小时前';
  return elapsed + ' 分钟前';
}

export default function StatusBar() {
  const providers = useProviders();
  const providerState = useProviderLoadState();
  const health = useMemo(() => summarizeProviderHealth(providers), [providers]);
  const [clock, setClock] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);

  const refreshText = formatRefresh(health.lastFetchedAt, clock);

  return (
    <div className="statusbar" role="status">
      {providerState === 'error' ? (
        <button type="button" className="query-retry" onClick={refreshProviders}>平台读取失败，重试</button>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
          <span className={`status-dot ${health.mode}`} />
          <span className="provider-health-text" title={health.text}>
            {providerState === 'loading' ? '正在读取平台…' : health.text}
          </span>
        </div>
      )}
      <span>平台用量</span>
      <span>{refreshText}</span>
      <img className="shen-deco shen-status" src={SHEN.coding} alt="" aria-hidden="true" />
    </div>
  );
}
