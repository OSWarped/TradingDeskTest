import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const proxy = { '/api/v1/': 'http://127.0.0.1:4174' };
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist-web' },
  server: { proxy, cors: false, host: '127.0.0.1' },
  preview: { proxy, cors: false, host: '127.0.0.1' },
});
