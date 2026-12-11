import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const benchmarkRoot = fileURLToPath(new URL('.', import.meta.url));
const workspaceRoot = resolve(benchmarkRoot, '../..');

/**
 * Answers `/api/delay?ms=` after the delay, so the fake API of the page
 * resolves from the network like a real one instead of from a timer (the
 * browser attributes long scripts to what started them).
 */
function delayedResponsePlugin(): Plugin {
  return {
    name: 'tsdf-benchmark-delayed-response',
    configurePreviewServer(server) {
      server.middlewares.use('/api/delay', (req, res) => {
        const delayMs = Number(
          new URL(req.url ?? '', 'http://localhost').searchParams.get('ms'),
        );
        setTimeout(() => {
          res.setHeader('content-type', 'application/json');
          res.end('{}');
        }, delayMs);
      });
    },
  };
}

/**
 * A production build (no dev-only code of the library, production React)
 * that is not minified and has one chunk per origin of the code, so the
 * profile can tell the library from React and from the benchmark page.
 */
export default defineConfig({
  root: benchmarkRoot,
  oxc: { jsx: { runtime: 'automatic' } },
  plugins: [delayedResponsePlugin()],
  build: {
    minify: false,
    outDir: resolve(benchmarkRoot, 'dist'),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        chunkFileNames: '[name].js',
        entryFileNames: '[name].js',
        // A chunk keeps the dependencies of its modules by default, which
        // puts the dependencies of the library in the library's chunk
        strictExecutionOrder: true,
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            {
              name(id) {
                if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) {
                  return 'react';
                }
                if (id.includes('node_modules')) {
                  const packageName =
                    /node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*node_modules\/)/.exec(
                      id,
                    )?.[1];
                  return `vendor-${(packageName ?? 'other').replaceAll(/[@/]/g, '_')}`;
                }
                if (id.startsWith(resolve(workspaceRoot, 'src'))) return 'tsdf';
                return null;
              },
            },
          ],
        },
      },
    },
  },
});
