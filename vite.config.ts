import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/** Writes this build's file list into the service worker, so one visit is enough to play offline. */
function offlineManifest(): Plugin {
  return {
    name: 'offline-manifest',
    apply: 'build',
    writeBundle(options, bundle) {
      const files = Object.keys(bundle)
        .filter(f => /\.(js|css|woff2)$/.test(f))
        .map(f => `/${f}`);
      for (const dir of ['assets', 'realms/thumbs']) {
        for (const f of readdirSync(path.resolve(import.meta.dirname, 'public', dir))) files.push(`/${dir}/${f}`);
      }
      files.sort();
      const build = createHash('sha1').update(files.join()).digest('hex').slice(0, 10);
      const sw = readFileSync(path.resolve(import.meta.dirname, 'public/sw.js'), 'utf8')
        .replace("'dev-build'", `'${build}'`)
        .replace('[/* build files */]', JSON.stringify(files));
      writeFileSync(path.join(options.dir ?? 'dist', 'sw.js'), sw);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), offlineManifest()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
    },
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        // Keep the big, rarely-changing libraries in their own cacheable chunks.
        manualChunks(id) {
          if (id.includes('node_modules/three')) return 'three';
          if (id.includes('node_modules/peerjs')) return 'peer';
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) return 'react';
          if (id.includes('node_modules/framer-motion') || id.includes('node_modules/motion-')) return 'motion';
          return undefined;
        },
      },
    },
  },
  server: {
    // AI Studio disables HMR via DISABLE_HMR to avoid flicker during agent edits.
    hmr: process.env.DISABLE_HMR !== 'true',
    watch: process.env.DISABLE_HMR === 'true' ? null : {},
  },
});
