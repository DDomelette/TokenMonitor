// 服务可能仍在绑定端口。关闭和轮换令牌必须等前一个操作结束，避免留下旧监听器。
function serializeService({ start, stop, rotateToken }) {
  let tail = Promise.resolve();
  function enqueue(operation) {
    const result = tail.then(operation);
    // 当前调用方仍能收到失败，队列继续执行后续恢复操作。
    tail = result.catch(() => {});
    return result;
  }

  return {
    start: () => enqueue(start),
    stop: () => enqueue(stop),
    rotateToken: () => enqueue(rotateToken)
  };
}

module.exports = { serializeService };
