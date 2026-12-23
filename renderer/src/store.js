import { useCallback, useSyncExternalStore } from 'react';
import * as api from './api.js';
import { createProviderData } from './provider-data.js';

const data = createProviderData(api);

export const initProviders = data.init;
export const refreshProviders = data.refreshProviders;

export function useProviderLoadState() {
  return useSyncExternalStore(data.subscribe, data.getLoadState, data.getLoadState);
}

export function useProviders() {
  return useSyncExternalStore(data.subscribe, data.getSnapshot, data.getSnapshot);
}

function useQuery(cache, key) {
  const subscribe = useCallback((listener) => cache.subscribe(key, listener), [cache, key]);
  const snapshot = () => cache.read(key);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function useQueryResult(cache, key) {
  const subscribe = useCallback((listener) => cache.subscribeState(key, listener), [cache, key]);
  const snapshot = useCallback(() => cache.readState(key), [cache, key]);
  const retry = useCallback(() => cache.retry(key), [cache, key]);
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  return Object.assign({}, state, { retry });
}

export function useDashboard(providerId) {
  return useQuery(data.dashboards, providerId);
}

export function useDashboardResult(providerId) {
  return useQueryResult(data.dashboards, providerId);
}

export function useHeatmap({ provider = 'all', year }) {
  return useQuery(data.heatmaps, JSON.stringify([provider, year]));
}

export function useHeatmapResult({ provider = 'all', year }) {
  return useQueryResult(data.heatmaps, JSON.stringify([provider, year]));
}

export function useUsageCharts({ days = 30, today = '' }) {
  return useQuery(data.usageCharts, JSON.stringify([days, today]));
}

export function useUsageChartsResult({ days = 30, today = '' }) {
  return useQueryResult(data.usageCharts, JSON.stringify([days, today]));
}
