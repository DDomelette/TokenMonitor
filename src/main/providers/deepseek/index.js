// DeepSeek Provider 适配器:组装 usage/balance/session/proxy,对外暴露统一 ProviderAdapter 接口。
const { UsageFetcher } = require('./usage');
const { fetchBalance } = require('./balance');
const { isDeepStrictEqual } = require('node:util');
const { isRetainedDay, retentionStartDay } = require('../../core/usage-retention');

const fetcher = new UsageFetcher();

// 平台用量只能按月查询,为让热力图/日聚合显示历史月份,每次轮询时向前回填这些月份。
const BACKFILL_MONTHS = 6;
// 近 90 天费用最多跨 4 个自然月；当月每次刷新，此前 3 个月按标记回填一次。
const BACKFILL_COST_MONTHS = 3;
// 已尝试抓取过的月份标记(含无数据月份,避免每轮轮询重复请求空月)。
const FETCHED_MONTHS_KEY = 'providers.deepseek.fetchedMonths';
const FETCHED_COST_MONTHS_KEY = 'providers.deepseek.fetchedCostMonths';

function monthKey(y, m) {
  return y + '-' + String(m).padStart(2, '0');
}

function requestOptionsFor(ctx) {
  // ProviderContext supplies both functions in production. Keep direct-mode callers and
  // focused adapter tests compatible when they provide only the store boundary.
  if (!ctx || typeof ctx.getProxyUrl !== 'function') {
    return {
      httpGet: ctx && ctx.httpGet,
      proxyUrl: null
    };
  }
  return {
    httpGet: ctx.httpGet,
    proxyUrl: ctx.getProxyUrl()
  };
}

// 把 amount.dailyData 按日持久化到 store 键 'usageDaily'('deepseek:<date>'),
// 形状与 codex/kimi 本地日志聚合一致(total/cached),并附加 models 供热力图和模型图。
function persistDaily(store, dailyData) {
  if (!Array.isArray(dailyData) || !dailyData.length) return;
  const usageDaily = { ...store.get('usageDaily') };
  const historyDays = store.get('data.historyDays');
  let changed = false;
  dailyData.forEach((d) => {
    if (!d || !d.date) return;
    if (!isRetainedDay(d.date, historyDays)) return;
    const total = Math.round(Number(d.total) || 0);
    if (total <= 0) return;
    const row = {
      input: 0,
      cached: Math.round(Number(d.cacheHit) || 0),
      output: 0,
      total: total,
      models: (d.models || []).map((m) => ({ model: m.model, tokens: m.tokens }))
    };
    if (isDeepStrictEqual(usageDaily['deepseek:' + d.date], row)) return;
    usageDaily['deepseek:' + d.date] = row;
    changed = true;
  });
  if (changed) store.set('usageDaily', usageDaily);
}

// 费用与 Token 使用相同的 provider:date 键，供 get:usage-charts 统一读取。
function persistCostDaily(store, dailyData) {
  if (!Array.isArray(dailyData) || !dailyData.length) return;
  const usageDailyCost = { ...store.get('usageDailyCost') };
  const historyDays = store.get('data.historyDays');
  let changed = false;
  dailyData.forEach((d) => {
    if (!d || !d.date) return;
    if (!isRetainedDay(d.date, historyDays)) return;
    const total = Number(d.total);
    if (!Number.isFinite(total) || total < 0) return;
    if (usageDailyCost['deepseek:' + d.date] === total) return;
    usageDailyCost['deepseek:' + d.date] = total;
    changed = true;
  });
  if (changed) store.set('usageDailyCost', usageDailyCost);
}

// 回填当前月之前的 BACKFILL_MONTHS 个月(只抓 amount,热力图不需要 cost)。
// 已抓取过的月份(含空月)记录在 FETCHED_MONTHS_KEY,跳过;失败即停,下轮轮询重试。
async function backfillMonths(store, token, month, year, requestOptions) {
  const done = new Set(store.get(FETCHED_MONTHS_KEY) || []);
  for (let i = 1; i <= BACKFILL_MONTHS; i++) {
    const d = new Date(year, month - 1 - i, 1);
    const y = d.getFullYear();
    const m = d.getMonth() + 1;
    const key = monthKey(y, m);
    if (done.has(key)) continue;
    try {
      const amount = await fetcher.fetchUsageAmount(token, m, y, requestOptions);
      persistDaily(store, amount.dailyData);
      done.add(key);
      store.set(FETCHED_MONTHS_KEY, Array.from(done));
    } catch (e) {
      break;
    }
  }
}

// 3 月初的近 30 天可能覆盖 1 月底。即使本地保留不足 30 天，也要补足展示窗口。
async function backfillCostHistory(store, usage, token, requestOptions) {
  const current = Array.isArray(usage.cost.dailyData) ? usage.cost.dailyData : [];
  persistCostDaily(store, current);
  const done = new Set(store.get(FETCHED_COST_MONTHS_KEY) || []);
  const start = retentionStartDay(30);
  const previousDays = new Map();
  for (let i = 1; i <= BACKFILL_COST_MONTHS; i++) {
    const date = new Date(usage.year, usage.month - 1 - i, 1);
    const year = date.getFullYear();
    const month = date.getMonth() + 1;
    const key = monthKey(year, month);
    // 上月为兼容旧 dashboard 每次取最新；更早月份静态回填一次即可。
    const inWindow = key >= start.slice(0, 7);
    if (i > 1 && done.has(key) && !inWindow) continue;
    try {
      const result = await fetcher.fetchUsageCost(token, month, year, requestOptions);
      const days = result && Array.isArray(result.dailyData) ? result.dailyData : [];
      persistCostDaily(store, days);
      if (!done.has(key)) {
        done.add(key);
        store.set(FETCHED_COST_MONTHS_KEY, Array.from(done));
      }
      for (const day of days) {
        if (day?.date && (i === 1 || day.date >= start)) previousDays.set(day.date, day);
      }
    } catch (e) {
      break;
    }
  }
  for (const day of current) previousDays.delete(day?.date);
  const extra = [...previousDays.values()].sort((a, b) => a.date.localeCompare(b.date));
  usage.cost.dailyData = extra.concat(current);
}

module.exports = {
  id: 'deepseek',
  displayName: 'DeepSeek',
  capabilities: { balance: true, webUsage: true, quota: false, localLog: false, realtimeProxy: true },

  authStatus(ctx) {
    return ctx.store.get('providers.deepseek.sessionToken') ? 'ok' : 'missing';
  },

  canFetchBalance(ctx) {
    return !!ctx.store.get('providers.deepseek.apiKey');
  },

  // 可选:余额(预付制)。
  fetchBalance(ctx) {
    const apiKey = ctx.store.get('providers.deepseek.apiKey');
    if (!apiKey) return Promise.resolve(null);
    return fetchBalance(apiKey, requestOptionsFor(ctx));
  },

  // 可选:web 用量(保持 DeepSeek 现有返回形状 { cost, amount, month, year, fellBack })。
  // 抓取成功后把日数据持久化进 store(图表跨周期显示),并回填历史月份。
  fetchUsage(ctx, { month, year }) {
    const token = ctx.store.get('providers.deepseek.sessionToken');
    if (!token) return Promise.resolve(null);
    const requestOptions = requestOptionsFor(ctx);
    return fetcher.fetchUsageWithFallback(
      token,
      month,
      year,
      requestOptions
    ).then(async (usage) => {
      const days = ctx.store.get('data.historyDays');
      // 老标记不记录被保留窗口过滤掉的行。窗口变动后，重新验证历史月份一次。
      if (days && ctx.store.get('providers.deepseek.backfillHistoryDays') !== days) {
        ctx.store.set(FETCHED_MONTHS_KEY, []);
        ctx.store.set(FETCHED_COST_MONTHS_KEY, []);
        ctx.store.set('providers.deepseek.backfillHistoryDays', days);
      }
      if (usage && usage.cost) await backfillCostHistory(ctx.store, usage, token, requestOptions);
      if (usage && usage.amount) persistDaily(ctx.store, usage.amount.dailyData);
      return backfillMonths(
        ctx.store,
        token,
        month,
        year,
        requestOptions
      ).then(() => usage);
    });
  }

  // quota: 无(预付制,额度即余额)
  // readLocalLog: 无(平台侧日志不落本机)
};
