import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset paths: the build works from any sub-path (GitHub Pages) and from file servers.
  base: './',
  plugins: [react()],
  build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 4000 },
  // The SDK loads its WebAssembly through dynamic imports; pre-bundling would break their paths.
  optimizeDeps: { exclude: ['@fhevm/sdk'] },
  worker: { format: 'es' },
});
