import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = { target: 'http://127.0.0.1:8080' };
export default defineConfig({ root: import.meta.dirname, plugins: [react()], server: { proxy: { '/api': api, '/h2h': api } }, build: { outDir: 'dist', emptyOutDir: true } });
