// 只有会影响卡片布局的内容才应使自动测高缓存失效。
// 轮询时间、其他平台的健康状态等快照变化不会改变 QuotaCard 的正常外观。
import { formatReset } from '../lib/format.js';

export function quotaContentSignature(provider) {
  if (!provider) return 'missing';
  const cached = provider.quotaCached || ['missing', 'expired'].includes(provider.authStatus);
  const quota = provider.quota;
  const now = Date.now();
  const visibleQuota = quota ? {
    billingMode: quota.billingMode,
    billingCycleEnd: quota.billingCycleEnd,
    planName: quota.planName,
    windows: (Array.isArray(quota.windows) ? quota.windows : []).map((win) => ({
      kind: win && win.kind,
      name: win && win.name,
      used: win && win.used,
      limit: win && win.limit,
      remaining: win && win.remaining,
      resetLabel: formatReset(win && win.resetsAt, now)
    }))
  } : quota;
  return JSON.stringify([
    provider.id,
    provider.displayName,
    provider.authStatus,
    provider.localLogStatus?.state,
    !!provider.localLogStatus?.lastRecordAt,
    visibleQuota,
    !!cached,
    cached ? provider.quotaFetchedAt : null
  ]);
}
