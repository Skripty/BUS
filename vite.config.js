import { defineConfig } from 'vite';
export default defineConfig({
  server: {
    host: '0.0.0.0',
    proxy: { '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true } }
  },
  build: { outDir: 'dist', sourcemap: true }
});
