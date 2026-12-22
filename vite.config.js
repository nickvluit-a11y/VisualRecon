import { defineConfig } from 'vite';
import { createGeoProxy } from './server/geo-proxy.js';

function geoProxyPlugin() {
  const handler = createGeoProxy();
  return {
    name: 'geo-proxy',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}

export default defineConfig({
  plugins: [geoProxyPlugin()],
  build: {
    chunkSizeWarningLimit: 900,
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    allowedHosts: true,
  },
});
