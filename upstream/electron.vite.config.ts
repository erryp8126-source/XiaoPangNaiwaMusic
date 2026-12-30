import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'electron-vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'path';
import ts from 'typescript';
import AutoImport from 'unplugin-auto-import/vite';
import { NaiveUiResolver } from 'unplugin-vue-components/resolvers';
import Components from 'unplugin-vue-components/vite';

import { buildDesktopCspHeader } from './src/main/modules/desktopCsp';

// Give the isolated frame its own document policy. Reuse the exact cooked template
// that ships in the WebView build, including its backslash escapes, without evaluating it.
function sandboxDocument() {
  const file = resolve('src/renderer/services/lxSandboxTransport.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || name.text !== 'IFRAME_SANDBOX_BOOTSTRAP_HTML' ||
          !initializer || !ts.isNoSubstitutionTemplateLiteral(initializer)) continue;
      const html = initializer.text;
      if (!html.includes('__SESSION_TOKEN__')) break;
      return html.replace('__SESSION_TOKEN__', 'location.hash.slice(1)');
    }
  }
  throw new Error('Missing LX iframe bootstrap template');
}

export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    resolve: {
      alias: {
        '@': resolve('src/renderer'),
        '@renderer': resolve('src/renderer'),
        '@i18n': resolve('src/i18n')
      }
    },
    plugins: [
      vue(),
      {
        name: 'desktop-lx-sandbox-document',
        generateBundle() {
          this.emitFile({ type: 'asset', fileName: 'lx-sandbox.html', source: sandboxDocument() });
        },
        configureServer(server) {
          server.middlewares.use('/lx-sandbox.html', (_req, res) => {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(sandboxDocument());
          });
        }
      },
      {
        name: 'inject-desktop-csp-meta',
        apply: 'build',
        transformIndexHtml(html) {
          const csp = buildDesktopCspHeader();
          return html.replace(
            '<meta charset="UTF-8" />',
            `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`
          );
        }
      },
      AutoImport({
        imports: [
          'vue',
          {
            'naive-ui': ['useDialog', 'useMessage', 'useNotification', 'useLoadingBar']
          }
        ]
      }),
      Components({
        resolvers: [NaiveUiResolver()]
      })
    ],
    publicDir: resolve('resources'),
    server: {
      host: '127.0.0.1',
      port: 2389
    }
  }
});
