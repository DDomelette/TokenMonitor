import React from 'react';
import QueryError from './QueryError.jsx';

export function ChartLegend({ items = [] }) {
  if (!items.length) return null;
  return (
    <div className="usage-chart-legend" aria-label="图例">
      {items.map((item) => (
        <span className="usage-chart-legend-item" key={item.id || item.name} title={item.name}>
          <span
            className={'usage-chart-legend-mark' + (item.line ? ' line' : '')}
            style={{ backgroundColor: item.color }}
            aria-hidden="true"
          />
          <span className="usage-chart-legend-name">{item.name}</span>
        </span>
      ))}
    </div>
  );
}

export default function UsageChartFrame({
  engine,
  title,
  subtitle,
  value,
  valueLabel,
  legend,
  actions,
  loading,
  empty,
  error,
  errorMessage,
  hasValue,
  onRetry,
  children
}) {
  return (
    <div className="usage-chart-frame">
      <div className="usage-chart-chrome">
        <header className="usage-chart-header">
          <div className="usage-chart-heading">
            <h3 className="usage-chart-title">{title}</h3>
            <p className="usage-chart-subtitle">{subtitle}</p>
          </div>
          {actions || (
            <div className="usage-chart-kpi">
              <strong className="usage-chart-value">{value}</strong>
              <span className="usage-chart-value-label">{valueLabel}</span>
            </div>
          )}
        </header>
        {Array.isArray(legend) ? <ChartLegend items={legend} /> : legend}
      </div>
      <div className="usage-chart-body">
        {children}
        {!error && !engine.error && (loading || engine.loading) ? (
          <div className="usage-chart-state">{loading ? '正在读取用量数据…' : '正在加载图表…'}</div>
        ) : null}
        {!loading && !error && !engine.loading && !engine.error && empty ? <div className="usage-chart-state">当前周期暂无数据</div> : null}
        {engine.error
          ? <QueryError message="图表加载失败" error onRetry={engine.retry} />
          : <QueryError message={errorMessage} error={error} hasValue={hasValue} onRetry={onRetry} />}
      </div>
    </div>
  );
}
