const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');

const { UsageFetcher, localTodayStr } = require('../src/main/providers/deepseek/usage');
const { fetchBalance } = require('../src/main/providers/deepseek/balance');
const deepseekAdapter = require('../src/main/providers/deepseek');

function mockHttpsSequence(bodies) {
  const original = https.request;
  const paths = [];
  let index = 0;
  https.request = function (options, callback) {
    paths.push(options.path);
    const req = new EventEmitter();
    req.setTimeout = function () {};
    req.destroy = function () {};
    req.end = function () {
      const res = new EventEmitter();
      res.statusCode = 200;
      callback(res);
      process.nextTick(function () {
        const body = bodies[Math.min(index, bodies.length - 1)];
        index++;
        res.emit('data', body);
        res.emit('end');
      });
    };
    return req;
  };
  return {
    paths() { return paths.slice(); },
    restore() { https.request = original; }
  };
}

const TODAY = localTodayStr();
const YESTERDAY = '2026-07-30';

function responseBody(dayData) {
  return JSON.stringify({
    code: 0,
    msg: '',
    data: {
      biz_code: 0,
      biz_msg: '',
      biz_data: [{
        total: [
          { model: 'deepseek-chat', usage: [
            { type: 'PROMPT_TOKEN', amount: '0' },
            { type: 'PROMPT_CACHE_HIT_TOKEN', amount: '100' },
            { type: 'PROMPT_CACHE_MISS_TOKEN', amount: '200' },
            { type: 'RESPONSE_TOKEN', amount: '300' },
            { type: 'REQUEST', amount: '0' }
          ] },
          { model: 'deepseek-reasoner', usage: [
            { type: 'PROMPT_TOKEN', amount: '0' },
            { type: 'PROMPT_CACHE_HIT_TOKEN', amount: '10' },
            { type: 'PROMPT_CACHE_MISS_TOKEN', amount: '20' },
            { type: 'RESPONSE_TOKEN', amount: '30' },
            { type: 'REQUEST', amount: '0' }
          ] }
        ],
        days: dayData || [
          { date: YESTERDAY, data: [{ model: 'deepseek-chat', usage: [
            { type: 'PROMPT_TOKEN', amount: '0' },
            { type: 'PROMPT_CACHE_HIT_TOKEN', amount: '10' },
            { type: 'PROMPT_CACHE_MISS_TOKEN', amount: '20' },
            { type: 'RESPONSE_TOKEN', amount: '30' },
            { type: 'REQUEST', amount: '0' }
          ] }] },
          { date: TODAY, data: [{ model: 'deepseek-chat', usage: [
            { type: 'PROMPT_TOKEN', amount: '0' },
            { type: 'PROMPT_CACHE_HIT_TOKEN', amount: '1' },
            { type: 'PROMPT_CACHE_MISS_TOKEN', amount: '2' },
            { type: 'RESPONSE_TOKEN', amount: '3' },
            { type: 'REQUEST', amount: '0' }
          ] }] }
        ]
      }]
    }
  });
}

function makeCtx(sessionToken) {
  return {
    store: {
      get: (key) => (key === 'providers.deepseek.sessionToken' ? sessionToken : null),
      set: () => {},
      delete: () => {}
    },
    logger: { log: () => {}, error: () => {} },
    getProxyUrl: () => null
  };
}

test('deepseek adapter fetchUsage persists daily tokens and backfills previous months', async () => {
  const body = responseBody();
  const mock = mockHttpsSequence([body]);
  const data = {};
  const ctx = {
    store: {
      get: (k) => (k === 'providers.deepseek.sessionToken' ? 'tok' : data[k]),
      set: (k, v) => { data[k] = v; }
    },
    getProxyUrl: () => null
  };
  try {
    await deepseekAdapter.fetchUsage(ctx, { month: 8, year: 2026 });
    // 当前月日数据持久化到 usageDaily(total/cached/models)
    const daily = data['usageDaily'];
    assert.equal(daily['deepseek:' + TODAY].total, 6);
    assert.equal(daily['deepseek:' + TODAY].cached, 1);
    assert.equal(daily['deepseek:' + YESTERDAY].total, 60);
    assert.equal(daily['deepseek:' + YESTERDAY].cached, 10);
    assert.ok(Array.isArray(daily['deepseek:' + TODAY].models));
    assert.equal(daily['deepseek:' + TODAY].models[0].model, 'deepseek-chat');
    // 回填:向前 6 个月各请求一次 amount,并记录已抓取标记
    const fetched = data['providers.deepseek.fetchedMonths'];
    ['2026-07', '2026-06', '2026-05', '2026-04', '2026-03', '2026-02'].forEach((mk) => {
      assert.ok(fetched.includes(mk), 'fetchedMonths 应含 ' + mk);
    });
    assert.ok(mock.paths().some((p) => p.includes('/api/v0/usage/amount?month=7&year=2026')));
  } finally {
    mock.restore();
  }
});

test('deepseek adapter fetchUsage skips months already marked fetched', async () => {
  const body = responseBody();
  const mock = mockHttpsSequence([body]);
  const data = {
    'providers.deepseek.fetchedMonths': ['2026-07', '2026-06', '2026-05', '2026-04', '2026-03', '2026-02']
  };
  const ctx = {
    store: {
      get: (k) => (k === 'providers.deepseek.sessionToken' ? 'tok' : data[k]),
      set: (k, v) => { data[k] = v; }
    },
    getProxyUrl: () => null
  };
  try {
    await deepseekAdapter.fetchUsage(ctx, { month: 8, year: 2026 });
    // Token 历史已标记；费用仍补抓上月及更前两月，为近 90 天图表建立本地日聚合。
    assert.equal(mock.paths().length, 5);
    assert.ok(mock.paths().some((p) => p.includes('/api/v0/usage/cost?month=7&year=2026')));
    assert.ok(mock.paths().some((p) => p.includes('/api/v0/usage/cost?month=6&year=2026')));
    assert.ok(mock.paths().some((p) => p.includes('/api/v0/usage/cost?month=5&year=2026')));
    assert.deepEqual(data['providers.deepseek.fetchedCostMonths'].sort(), ['2026-05', '2026-06', '2026-07']);
    assert.ok(data['usageDailyCost']['deepseek:' + TODAY] > 0);
  } finally {
    mock.restore();
  }
});

test('deepseek adapter fetchUsage prepends previous-month cost days for the 30-day window', async () => {
  // bodies[0] = 当月(8 月)cost;bodies[1] 之后复用 = 当月 amount 与上月(7 月)cost
  const currentCostBody = responseBody([
    { date: '2026-08-01', data: [{ model: 'deepseek-chat', usage: [{ type: 'RESPONSE_TOKEN', amount: '5' }] }] },
    { date: '2026-08-02', data: [{ model: 'deepseek-chat', usage: [{ type: 'RESPONSE_TOKEN', amount: '7' }] }] }
  ]);
  const prevMonthBody = responseBody([
    { date: '2026-07-30', data: [{ model: 'deepseek-chat', usage: [{ type: 'RESPONSE_TOKEN', amount: '11' }] }] },
    { date: '2026-07-31', data: [{ model: 'deepseek-chat', usage: [{ type: 'RESPONSE_TOKEN', amount: '13' }] }] }
  ]);
  const mock = mockHttpsSequence([currentCostBody, prevMonthBody]);
  const data = {
    'providers.deepseek.fetchedMonths': ['2026-07', '2026-06', '2026-05', '2026-04', '2026-03', '2026-02']
  };
  const ctx = {
    store: {
      get: (k) => (k === 'providers.deepseek.sessionToken' ? 'tok' : data[k]),
      set: (k, v) => { data[k] = v; }
    },
    getProxyUrl: () => null
  };
  try {
    const usage = await deepseekAdapter.fetchUsage(ctx, { month: 8, year: 2026 });
    // 上月费用日拼在当月之前,跨月的近 30 天窗口不缺尾
    assert.deepEqual(usage.cost.dailyData.map((d) => d.date), [
      '2026-07-30', '2026-07-31', '2026-08-01', '2026-08-02'
    ]);
    // 返回月份保持当月、未触发回退(aggregate 由响应 total 字段构成,与日数据拼接无关)
    assert.equal(usage.month, 8);
    assert.equal(usage.fellBack, false);
  } finally {
    mock.restore();
  }
});

test('deepseek adapter fetchUsage normalizes legacy usage payload', async () => {
  const body = responseBody();
  const mock = mockHttpsSequence([body, body]);
  try {
    const adapter = await new UsageFetcher().fetchUsageWithFallback('token', 8, 2026);
    assert.equal(adapter.cost.aggregate.totalCost, 660);
    assert.equal(adapter.cost.aggregate.todayCost, 6);
    assert.equal(adapter.amount.aggregate.totalTokens, 660);
    assert.equal(adapter.amount.aggregate.todayTokens, 6);
    assert.equal(adapter.amount.aggregate.cacheHit, 110);
    assert.equal(adapter.amount.aggregate.cacheMiss, 220);
    assert.equal(adapter.cost.dailyData.length, 2);
    assert.equal(adapter.amount.dailyData.length, 2);
    assert.equal(adapter.fellBack, false);
    assert.equal(adapter.month, 8);
  } finally {
    mock.restore();
  }
});

test('deepseek adapter fetchUsage accepts a custom host', async () => {
  const mock = mockHttpsSequence([responseBody(), responseBody()]);
  try {
    const fetcher = new UsageFetcher('mock.deepseek.test');
    await fetcher.fetchUsageWithFallback('token', 8, 2026);
    assert.equal(mock.paths().length, 2);
    assert.ok(mock.paths()[0].includes('/api/v0/usage/cost?month=8&year=2026'));
  } finally {
    mock.restore();
  }
});

test('deepseek balance fetcher normalizes the balance payload', async () => {
  const original = https.request;
  https.request = function (options, callback) {
    const req = new EventEmitter();
    req.setTimeout = function () {};
    req.destroy = function () {};
    req.end = function () {
      const res = new EventEmitter();
      res.statusCode = 200;
      callback(res);
      process.nextTick(function () {
        res.emit('data', JSON.stringify({
          is_available: true,
          balance_infos: [{
            currency: 'CNY',
            total_balance: '100.5',
            granted_balance: '50',
            topped_up_balance: '50.5'
          }]
        }));
        res.emit('end');
      });
    };
    return req;
  };
  try {
    const info = await fetchBalance('sk-test');
    assert.deepEqual(info, {
      available: true,
      currency: 'CNY',
      total: '100.5',
      granted: '50',
      toppedUp: '50.5'
    });
  } finally {
    https.request = original;
  }
});

test('March 1 includes January 31 in both the fee card and chart, even after an incomplete monthly response', async (t) => {
  const now = Date.parse('2026-03-01T04:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { getLast30DaysCost } = await import('../renderer/src/fee-card-date.mjs');
  const { mergeCostDaily, buildUsageCharts } = require('../src/main/core/usage-charts');
  const stored = { 'deepseek:2026-01-31': 5, 'deepseek:2026-03-01': 7 };
  const official = [{ date: '2026-02-01', total: 2 }, { date: '2026-03-01', total: 3 }];
  const chart = buildUsageCharts({
    days: 30, today: '2026-03-01', usageDailyCost: stored, deepseekStats: { costDaily: official }
  });
  assert.equal(getLast30DaysCost(mergeCostDaily(official, stored), now), 10);
  assert.equal(chart.deepseekCost.total, 10);
  const data = { 'providers.deepseek.sessionToken': 'test', 'data.historyDays': 7 };
  const ctx = { store: { get: key => data[key], set: (key, value) => { data[key] = value; } } };
  t.mock.method(UsageFetcher.prototype, 'fetchUsageWithFallback', async () => ({
    year: 2026, month: 3, cost: { dailyData: [official[1]] }
  }));
  t.mock.method(UsageFetcher.prototype, 'fetchUsageAmount', async () => ({ dailyData: [] }));
  t.mock.method(UsageFetcher.prototype, 'fetchUsageCost', async (_, month) => ({
    dailyData: month === 2 ? [official[0]] : month === 1 ? [{ date: '2026-01-31', total: 5 }] : []
  }));
  for (const days of [7, 7, 90]) {
    data['data.historyDays'] = days;
    const usage = await deepseekAdapter.fetchUsage(ctx, { month: 3, year: 2026 });
    assert.equal(getLast30DaysCost(usage.cost.dailyData, now), 10);
    assert.equal(data.usageDailyCost['deepseek:2026-01-31'], days === 7 ? undefined : 5);
  }
});
