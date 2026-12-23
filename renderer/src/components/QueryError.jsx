import React from 'react';

export default function QueryError({ error, hasValue, onRetry, message }) {
  if (!error) return null;
  return (
    <div className={'query-error' + (hasValue ? ' query-error-stale' : '')} role="alert">
      <span>{message || (hasValue ? '更新失败，当前显示上次数据' : '用量数据读取失败')}</span>
      {onRetry ? <button type="button" className="query-retry" onClick={onRetry}>重试</button> : null}
    </div>
  );
}
