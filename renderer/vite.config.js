import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './', // Electron file:// 加载必须相对路径
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/zrender/')) return 'zrender';
          if (id.includes('/node_modules/echarts/')) return 'echarts';
          // 基础样式随入口加载，避免把布局脚本也加入迷你窗的 modulepreload。
          if (id.includes('/node_modules/gridstack/') && id.endsWith('.js')) return 'gridstack';
        }
      }
    }
  },
  server: { port: 5199 }
});
