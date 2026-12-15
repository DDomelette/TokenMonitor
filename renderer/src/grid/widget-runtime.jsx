// 注册表的运行时半边：同类组件共享数据订阅和渲染入口，Dashboard 不再按 id 拼结构。
import React, { useCallback, useEffect } from 'react';
import { list, get, registerRuntime, getRuntime } from './components.js';
import { quotaContentSignature } from './content-signature.js';
import { send } from '../api.js';
import { useDashboardResult, useProviders } from '../store.js';
import FeeCard from '../components/FeeCard.jsx';
import QueryError from '../components/QueryError.jsx';
import ChartWidget from '../components/ChartWidget.jsx';
import QuotaCard from '../components/QuotaCard.jsx';
import TokenHeatmap from '../components/TokenHeatmap.jsx';
import ProviderBar from '../components/ProviderBar.jsx';
import TokenSpeedCard from '../components/TokenSpeedCard.jsx';

function useDeepSeekDashboard(onContentChange) {
  const query = useDashboardResult('deepseek');
  const dashboard = query.value;
  useEffect(() => {
    if (onContentChange) onContentChange();
  }, [dashboard, query.error, onContentChange]);
  return query;
}

function FeeWidget({ id, onContentChange }) {
  const query = useDeepSeekDashboard(onContentChange);
  const dashboard = query.value;
  return (
    <div className="widget-query-wrap">
      <FeeCard
        id={id}
        balance={dashboard ? dashboard.balance : null}
        stats={dashboard ? dashboard.stats : null}
      />
      <QueryError error={query.error} hasValue={query.hasValue} onRetry={query.retry} />
    </div>
  );
}

function UsageChartWidget({ id }) {
  // 图表直接订阅 useUsageCharts；这里不再额外订阅不会被消费的 Dashboard。
  return <ChartWidget id={id} />;
}

function QuotaWidget({ definition, onContentChange }) {
  const providers = useProviders();
  const provider = providers.find((candidate) => candidate.id === definition.providerId);
  const contentSignature = quotaContentSignature(provider);
  useEffect(() => {
    if (onContentChange) onContentChange();
  }, [contentSignature, onContentChange]);
  if (!provider) return <div className="embed-empty">未检测到 {definition.providerId} 数据源</div>;
  return (
    <QuotaCard
      provider={provider}
      quotaState={provider.quota}
      authStatus={provider.authStatus}
      quotaFetchedAt={provider.quotaFetchedAt}
      onRetry={() => send('refresh:dashboard')}
    />
  );
}

const runtimeComponents = {
  fee: FeeWidget,
  quota: QuotaWidget,
  'usage-chart': UsageChartWidget,
  'provider-bar': ProviderBar,
  'token-speed': TokenSpeedCard,
  heatmap: TokenHeatmap
};

list().forEach((definition) => {
  const Component = runtimeComponents[definition.renderer];
  if (!Component) throw new Error('Unknown component renderer: ' + definition.renderer);
  registerRuntime(definition.id, { Component });
});

export default function RegisteredWidgetBody({ id, onContentChange }) {
  const definition = get(id);
  const runtime = getRuntime(id);
  const Component = runtime && runtime.Component;
  const notifyContentChange = useCallback(() => {
    if (onContentChange) onContentChange(id);
  }, [id, onContentChange]);
  if (!definition || !Component) return <div className="embed-empty">组件未注册：{id}</div>;
  return <Component id={id} definition={definition} onContentChange={notifyContentChange} />;
}
