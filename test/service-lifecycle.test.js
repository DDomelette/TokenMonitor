const test = require('node:test');
const assert = require('node:assert/strict');
const { startMCP } = require('../src/main/mcp');
const { startIngest } = require('../src/main/providers/dsh/ingest');

function runtime(create) {
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const data = new Map();
  const events = [];
  const service = create({
    store: { get: key => data.get(key), set: (key, value) => data.set(key, value) },
    logger: { log() {}, error(err) { throw new Error(err); } },
    async startServer({ token }) {
      events.push(['start', token]);
      entered();
      await pending;
      return { url: 'mock', close: async () => events.push(['stop', token]) };
    }
  });
  return { service, release, ready, events };
}

for (const [name, create] of [['MCP', startMCP], ['Harness', startIngest]]) {
  test(name + ' delayed startup followed by duplicate start and immediate stop closes once', async () => {
    const { service, events, ready, release } = runtime(create);
    const start = service.start();
    await ready;
    const duplicate = service.start();
    const stopped = service.stop();
    release();
    await Promise.all([start, duplicate, stopped]);
    assert.equal(service.isRunning(), false);
    assert.deepEqual(events.map(e => e[0]), ['start', 'stop']);
  });

  test(name + ' rotates a token during startup without an orphaned listener', async () => {
    const { service, events, ready, release } = runtime(create);
    const start = service.start();
    await ready;
    const rotation = service.rotateToken();
    release();
    await start;
    const token = await rotation;
    assert.notEqual(token, events[0][1]);
    assert.deepEqual(events.map(e => e[0]), ['start', 'stop', 'start']);
    assert.equal(events[2][1], token);
    await service.stop();
  });
}
