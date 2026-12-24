import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';
import {loadEnv} from 'vite';

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const staticDemo = env.VITE_DEMO_MODE === 'true';
  return {
    base: staticDemo ? '/DairyOS-Production/' : '/',
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        ...(staticDemo ? {
          // Static demo mode used to alias mockDairyData to a separate
          // staticDemoData.ts, which was deleted (dead code, zero imports).
          // Point the alias at the real mock data module instead.
          '../data/mockDairyData': path.resolve(import.meta.dirname, 'src/data/mockDairyData.ts'),
          './data/mockDairyData': path.resolve(import.meta.dirname, 'src/data/mockDairyData.ts'),
        } : {}),
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      port: 3000,
      proxy: {
        '/api': {
          target: 'http://localhost:5000',
          changeOrigin: true,
        },
        // Tenant-prefixed API calls (Phase 3): when the app is served
        // under /t/<slug>/, the API client calls /t/<slug>/api/v1/...
        // so the dev server must forward those to the API too. The
        // regex only matches /api paths under a tenant prefix — page
        // loads such as /t/<slug>/ still fall through to Vite's SPA
        // fallback. Without this, tenant logins cannot work under
        // `vite dev` (the login POST 404s in Vite).
        '^/t/[^/]+/api': {
          target: 'http://localhost:5000',
          changeOrigin: true,
        },
      },
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
    build: {
      chunkSizeWarningLimit: 800,
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (id.includes('node_modules')) {
              if (id.includes('react') || id.includes('react-dom')) {
                return 'vendor-react';
              }
              if (id.includes('lucide-react')) {
                return 'vendor-icons';
              }
              if (id.includes('motion')) {
                return 'vendor-motion';
              }
            }
          },
        },
      },
    },
  };
});
