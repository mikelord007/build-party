import { defineConfig, type Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const webRoot = resolve(import.meta.dirname, 'web');

/** Simulates the authenticated, content-addressed asset gateway: /gated/<file> needs a bearer token. */
function gatedAssets(): Plugin {
  return {
    name: 'probe-gated-assets',
    configureServer(server) {
      server.middlewares.use('/gated/', (req, res) => {
        if (req.headers.authorization !== 'Bearer probe-token') {
          res.statusCode = 401;
          res.end('missing token');
          return;
        }
        const file = (req.url ?? '').split('?')[0]!.replace(/^\/+/, '');
        try {
          const body = readFileSync(resolve(webRoot, 'public/generated', file));
          res.setHeader('content-type', 'model/gltf-binary');
          res.setHeader('cache-control', 'private, max-age=31536000, immutable');
          res.end(body);
        } catch {
          res.statusCode = 404;
          res.end('not found');
        }
      });
    },
  };
}

export default defineConfig({
  root: webRoot,
  plugins: [gatedAssets()],
  server: { host: '127.0.0.1', strictPort: true },
  build: {
    outDir: resolve(import.meta.dirname, 'dist'),
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        pc: resolve(webRoot, 'pc.html'),
        net: resolve(webRoot, 'net.html'),
        physics: resolve(webRoot, 'physics.html'),
      },
    },
  },
});
