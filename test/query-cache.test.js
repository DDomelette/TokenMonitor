const test = require('node:test');
const assert = require('node:assert/strict');
const { createQueryCache } = require('../renderer/src/lib/query-cache.js');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

function timers() {
  let id = 0;
  const tasks = new Map();
  return {
    tasks,
    setTimeout(callback, delay) {
      const handle = ++id;
      tasks.set(handle, { callback, delay });
      return handle;
    },
    clearTimeout(handle) { tasks.delete(handle); },
    fireNext() {
      const next = tasks.entries().next();
      assert.equal(next.done, false, 'expected a retry timer');
      tasks.delete(next.value[0]);
      next.value[1].callback();
    }
  };
}

test('query state exposes the first failure and a manual retry recovers', async () => {
  const first = deferred();
  const cache = createQueryCache(() => first.promise, { retryDelays: [] });
  const states = [];
  const unsubscribe = cache.subscribeState('deepseek', () => states.push(cache.readState('deepseek')));
  await flush();
  assert.equal(cache.readState('deepseek').loading, true);
  first.reject(new Error('network unavailable'));
  await flush();
  assert.equal(cache.readState('deepseek').error, 'network unavailable');
  assert.equal(cache.readState('deepseek').hasValue, false);
  assert.equal(cache.readState('deepseek').loading, false);

  const retrying = cache.retry('deepseek');
  await retrying;
  assert.equal(cache.readState('deepseek').error, 'network unavailable');
  unsubscribe();
});

test('manual retry replaces a rejected load and clears the error', async () => {
  let attempt = 0;
  const cache = createQueryCache(async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('offline');
    return { total: 42 };
  }, { retryDelays: [] });
  const unsubscribe = cache.subscribeState('usage', () => {});
  await flush();
  assert.equal(cache.readState('usage').error, 'offline');
  await cache.retry('usage');
  assert.deepEqual(cache.readState('usage').value, { total: 42 });
  assert.equal(cache.readState('usage').hasValue, true);
  assert.equal(cache.readState('usage').error, null);
  unsubscribe();
});

test('automatic retries use the finite backoff and unsubscribe cancels the timer', async () => {
  const clock = timers();
  let loads = 0;
  const cache = createQueryCache(async () => {
    loads += 1;
    throw new Error('offline');
  }, { retryDelays: [1000, 5000], setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const unsubscribe = cache.subscribeState('heatmap', () => {});
  await flush();
  assert.equal(loads, 1);
  assert.deepEqual(Array.from(clock.tasks.values()).map((task) => task.delay), [1000]);
  clock.fireNext();
  await flush();
  assert.equal(loads, 2);
  assert.deepEqual(Array.from(clock.tasks.values()).map((task) => task.delay), [5000]);
  unsubscribe();
  assert.equal(clock.tasks.size, 0);
  clock.fireNext = () => assert.fail('cancelled retry must not run');
});

test('finite backoff stops after the configured attempts', async () => {
  const clock = timers();
  let loads = 0;
  const cache = createQueryCache(async () => { loads += 1; throw new Error('offline'); }, {
    retryDelays: [0], setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout
  });
  const unsubscribe = cache.subscribeState('chart', () => {});
  await flush();
  clock.fireNext();
  await flush();
  assert.equal(loads, 2);
  assert.equal(clock.tasks.size, 0);
  unsubscribe();
});

test('a refresh failure retains the last successful value and clears on recovery', async () => {
  let fail = false;
  let value = { total: 1 };
  const cache = createQueryCache(async () => {
    if (fail) throw new Error('temporary failure');
    return value;
  }, { retryDelays: [] });
  const unsubscribe = cache.subscribeState('usage', () => {});
  await flush();
  assert.equal(cache.readState('usage').value.total, 1);

  value = { total: 2 };
  fail = true;
  cache.invalidate();
  await flush();
  assert.equal(cache.readState('usage').value.total, 1);
  assert.equal(cache.readState('usage').hasValue, true);
  assert.equal(cache.readState('usage').error, 'temporary failure');

  fail = false;
  await cache.retry('usage');
  assert.equal(cache.readState('usage').value.total, 2);
  assert.equal(cache.readState('usage').error, null);
  unsubscribe();
});

test('identical values keep the old reference and do not redraw value subscribers', async () => {
  let notifications = 0;
  const cache = createQueryCache(async () => ({ total: 1 }));
  const unsubscribe = cache.subscribe('same', () => { notifications += 1; });
  await flush();
  const value = cache.read('same');
  assert.equal(notifications, 1);
  cache.invalidate();
  await flush();
  assert.equal(cache.read('same'), value);
  assert.equal(notifications, 1);
  unsubscribe();
});

test('inactive query limit preserves active subscriptions and unfinished loads', async () => {
  const pending = deferred();
  const cache = createQueryCache(key => key === 'busy' ? pending.promise : key, { maxInactive: 1 });
  const off = cache.subscribe('visible', () => {});
  const busy = cache.request('busy');
  await cache.request('old');
  await cache.request('latest');
  assert.equal(cache.read('visible'), 'visible');
  assert.equal(cache.read('old'), null);
  assert.equal(cache.read('latest'), 'latest');
  assert.equal(cache.request('busy'), busy);
  pending.resolve(42);
  await busy;
  assert.equal(cache.read('busy'), 42);
  assert.equal(cache.read('latest'), null);
  off();
  assert.equal(cache.read('visible'), 'visible');
});
