import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';
import {defineConfig} from 'vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

// Deferred chunks loaded only when the user opens online AI connection/comparison tools or invokes Gemini
const RUNTIME_ONLY_CHUNK_PREFIXES = [
  '/assets/gemini-sdk-',
  '/assets/AIConnectionsModal-',
  '/assets/ModelComparisonTab-',
];

function shouldPrecacheAsset(relPath: string): boolean {
  return !RUNTIME_ONLY_CHUNK_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function collectDistFiles(dir: string, baseDir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectDistFiles(fullPath, baseDir));
    } else {
      const rel = '/' + path.relative(baseDir, fullPath).replace(/\\/g, '/');
      if (rel !== '/sw.js' && rel !== '/_routes.json' && /\.(js|css|html|json|svg|png|ico|woff2?)$/i.test(rel)) {
        results.push(rel);
      }
    }
  }
  return results;
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs still resolve
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(rootDir, 'dist');
          const srcAssets = path.resolve(rootDir, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
      // Injects build-specific cache version and selective precache list into dist/sw.js
      {
        name: 'inject-sw-precache',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) return;
          const distDir = path.resolve(rootDir, 'dist');
          const swPath = path.join(distDir, 'sw.js');
          if (fs.existsSync(distDir) && fs.existsSync(swPath)) {
            const allAssets = Array.from(new Set(['/', ...collectDistFiles(distDir, distDir)])).sort();
            const precacheAssets = allAssets.filter(shouldPrecacheAsset);
            const hasher = crypto.createHash('sha256');
            for (const rel of allAssets) {
              if (rel === '/') continue;
              const abs = path.join(distDir, rel.replace(/^\//, ''));
              if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
                hasher.update(rel);
                hasher.update(fs.readFileSync(abs));
              }
            }
            const buildVersion = `novel-agent-v4-${hasher.digest('hex').slice(0, 8)}`;
            const swCode = fs.readFileSync(swPath, 'utf-8');
            const updated = swCode
              .replace(
                /\/\* __CACHE_NAME__ \*\/ '[^']*';/,
                `${JSON.stringify(buildVersion)};`
              )
              .replace(
                /\/\* __PRECACHE_ASSETS__ \*\/ \[[\s\S]*?\];/,
                `${JSON.stringify(precacheAssets, null, 2)};`
              );
            fs.writeFileSync(swPath, updated, 'utf-8');
          }
        },
      },
    ],
    optimizeDeps: {
      include: ['react', 'react-dom', 'react-dom/client', 'lucide-react'],
    },
    build: {
      rolldownOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/@google/genai')) {
              return 'gemini-sdk';
            }
            if (
              id.includes('node_modules/react/') ||
              id.includes('node_modules/react-dom/') ||
              id.includes('node_modules/scheduler/')
            ) {
              return 'react-vendor';
            }
          },
        },
      },
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@': path.resolve(rootDir, '.'),
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
