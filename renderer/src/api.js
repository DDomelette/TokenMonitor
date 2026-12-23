// window.api 的 React 侧封装(IPC 白名单见 src/preload/preload.js)。
const api = window.api;

export function refreshDashboard() {
  return api.invoke('refresh:dashboard');
}

export function getProviders() {
  return api.invoke('get:providers');
}

export function getDashboard(providerId) {
  return api.invoke('get:dashboard', providerId);
}

export function getHeatmap(arg) {
  return api.invoke('get:heatmap', arg);
}

export function getUsageCharts(arg) {
  return api.invoke('get:usage-charts', arg);
}

export function getTokenSpeed() {
  return api.invoke('get:token-speed');
}

export function getEdgeDockState() {
  return api.invoke('get:edge-dock-state');
}

export function getBounds() {
  return api.invoke('get:bounds');
}

// 同一渲染进程共享设置快照。广播可先于首次读取返回，以最新广播为准。
let settingsSnapshot;
let pendingSettings;
let subscribed = false;
export function getSettings() {
  if (!subscribed) {
    subscribed = true;
    api.on('settings:loaded', (settings) => {
      settingsSnapshot = settings;
      pendingSettings = null;
    });
  }
  if (settingsSnapshot) return Promise.resolve(settingsSnapshot);
  if (!pendingSettings) {
    const request = api.invoke('get:settings').then((settings) => {
      if (pendingSettings === request) settingsSnapshot = settings;
      return settingsSnapshot || settings;
    }).finally(() => {
      if (pendingSettings === request) pendingSettings = null;
    });
    pendingSettings = request;
  }
  return pendingSettings;
}

export function onProvidersChanged(cb) {
  return api.on('providers:changed', cb);
}

export function onTokenSpeedChanged(cb) {
  return api.on('token-speed:changed', cb);
}

export function saveSetting(key, value) {
  settingsSnapshot = pendingSettings = null;
  return api.invoke('settings:save', { key, value });
}

export function onBoundsChanged(cb) {
  return api.on('window:bounds-changed', cb);
}

export function on(channel, cb) {
  return api.on(channel, cb);
}

export function send(channel, data) {
  return api.send(channel, data);
}

export function toggleMini() {
  return api.send('window:toggle-mini');
}

export const windowDrag = {
  isMaximized: () => api.invoke('window:is-maximized'),
  onState: (cb) => api.on('window:maximize-state', cb),
  start: (point) => api.invoke('window:start-maximized-drag', point)
};

export default api;
