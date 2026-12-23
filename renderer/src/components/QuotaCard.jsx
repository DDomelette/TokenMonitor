// 订阅制额度卡片:由 windows 数组驱动(不写死两条);subscription 模式不显示任何金额;
// authStatus==='expired' 且无缓存数据时替换为重试入口(Kimi 可在设置里登录网页自助恢复;
// Codex 凭证由本机 CLI 维护,应用只读无法代授权,按钮只做立即重试,提示用户先去终端跑一次 CLI);
// 过期但有缓存数据时正常显示额度,顶部加警示条(显示数据时间+重试),下轮成功自动更新。
// 套餐徽标:prolite→5x Pro / pro→20x Pro / plus→Plus 套餐;未检测到(API 用户)不显示。
import React from 'react';
import WindowBar from './WindowBar.jsx';

function planBadgeLabel(planName) {
  const p = (planName || '').trim().toLowerCase();
  if (!p) return null;
  if (p === 'prolite') return '5x Pro';
  if (p === 'pro') return '20x Pro';
  if (p === 'plus') return 'Plus 套餐';
  return planName;
}

// Kimi 套餐名是音乐术语(andante/moderato/allegretto/allegro),首字母大写原样展示
function kimiPlanLabel(planName) {
  const p = (planName || '').trim();
  if (!p) return null;
  return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
}

function formatFetchedAt(fetchedAt) {
  if (!fetchedAt) return '上次';
  const d = new Date(Number(fetchedAt));
  if (!Number.isFinite(d.getTime())) return '上次';
  const time = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  // 只写 HH:mm 会让昨天/更早的数据读起来像今天的,跨天必须带日期
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  if (sameDay) return time;
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + time;
}

function LocalLogStatus({ provider }) {
  const status = provider?.localLogStatus;
  if (!status) return null;
  const labels = {
    'catching-up': '正在补录本地用量',
    unavailable: '部分日志目录暂不可用',
    missing: '未发现本地用量日志',
    error: '本地日志读取失败',
    ready: status.lastRecordAt ? '最近用量' : '本地日志暂无新增用量'
  };
  return (
    <div
      className="quota-card-cycle"
      title={status.deferredFiles ? '已保留 ' + status.deferredFiles + ' 个迁移后变短的旧会话，其他会话正常采集' : undefined}
    >
      {labels[status.state]}
      {status.lastRecordAt ? ' · ' + formatFetchedAt(status.lastRecordAt) : ''}
    </div>
  );
}

export default function QuotaCard({ provider, quotaState, authStatus, quotaFetchedAt, onRetry }) {
  const expired = authStatus === 'expired';
  const cached = expired || authStatus === 'missing' || provider?.quotaCached;
  const cacheHint = expired ? '凭证已过期,显示' : authStatus === 'missing' ? '未登录，显示' : '额度未更新，显示';
  const isKimi = !!(provider && provider.id === 'kimi');

  if (expired && !quotaState) {
    return (
      <div className="quota-card quota-expired">
        <div className="quota-card-head">
          <span className="quota-card-plan">{provider ? provider.displayName : ''} 登录已过期</span>
        </div>
        <LocalLogStatus provider={provider} />
        <button className="quota-reauth-btn" onClick={onRetry}>立即重试</button>
        <div className="quota-reauth-hint">{
          isKimi
            ? '请到设置中登录 Kimi 网页(月额度通道)恢复,或在终端运行一次 kimi CLI 后点此重试'
            : '凭证由本机 ' + (provider ? provider.id : '') + ' CLI 维护,请先在终端运行一次 ' + (provider ? provider.id : '') + ',再点此重试'
        }</div>
      </div>
    );
  }

  if (!quotaState) {
    return (
      <div className="quota-card quota-empty">
        <div className="quota-card-head"><span className="quota-card-plan">{provider ? provider.displayName : ''}</span></div>
        <div className="quota-empty-text">暂无额度数据</div>
        <LocalLogStatus provider={provider} />
      </div>
    );
  }

  const windows = quotaState.windows || [];
  const title = (provider && provider.displayName) || quotaState.planName || '';
  const badge = !isKimi && quotaState.planName && quotaState.planName !== title
    ? planBadgeLabel(quotaState.planName)
    : null;
  const kimiPlan = isKimi ? kimiPlanLabel(quotaState.planName) : null;
  return (
    <div className={windows.length >= 3 ? 'quota-card quota-card--compact' : 'quota-card'}>
      {cached ? (
        <div className="quota-stale-banner">
          <span className="quota-stale-text">{cacheHint} {formatFetchedAt(quotaFetchedAt)} 的数据</span>
          <button className="quota-stale-retry" onClick={onRetry}>重试</button>
        </div>
      ) : null}
      <div className="quota-card-head">
        <span className="quota-card-plan">{title}</span>
        {badge ? <span className="quota-card-plan-badge">{badge}</span> : null}
        {kimiPlan ? <span className="quota-card-plan-kimi">{kimiPlan}</span> : null}
      </div>
      {windows.map((w) => (
        <WindowBar key={(w.name || '') + w.kind} kind={w.kind} name={w.name} used={w.used} limit={w.limit} remaining={w.remaining} resetsAt={w.resetsAt} />
      ))}
      <LocalLogStatus provider={provider} />
      {quotaState.billingMode === 'subscription' && quotaState.billingCycleEnd ? (
        <div className="quota-card-cycle">订阅续费日:{quotaState.billingCycleEnd}</div>
      ) : null}
    </div>
  );
}
