import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base relativo: funciona em qualquer subcaminho (ex.: GitHub Pages)
export default defineConfig({
  base: './',
  plugins: [react()],
  // em desenvolvimento, a API do servidor (npm run dev:server) responde em /api
  server: { port: 5180, strictPort: true, proxy: { '/api': { target: 'http://localhost:8787', changeOrigin: false } } },
  test: { environment: 'node' },
} as any);
