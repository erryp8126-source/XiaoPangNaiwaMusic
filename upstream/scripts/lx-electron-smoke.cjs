// Run with Electron after electron-vite build. No account, user library or network required.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naiwa-lx-'));
app.setPath('userData', dir);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const out = path.resolve(__dirname, '../out/renderer');
  const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/i)?.[1];
  assert.ok(csp && /script-src 'self';/.test(csp));
  const file = fs.readdirSync(path.join(out, 'assets')).find(name => /^lxSandboxTransport-.*\.js$/.test(name));
  fs.copyFileSync(path.join(out, 'assets', file), path.join(dir, 'transport.js'));
  fs.copyFileSync(path.join(out, 'lx-sandbox.html'), path.join(dir, 'lx-sandbox.html'));
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}"><body><script type="module" src="./fixture.js"></script>`);
  fs.writeFileSync(path.join(dir, 'fixture.js'), `
    import { createLxSandboxTransport } from './transport.js';
    window.electron = {};
    const worker = createLxSandboxTransport();
    window.result = new Promise(resolve => {
      worker.onmessage = ({data}) => {
        if (data.type === 'exec-yielded') return;
        const frame = document.querySelector('iframe');
        resolve({type: data.type, id: data.callId, opaque: frame.contentDocument === null});
        worker.terminate();
      };
      // With no script loaded the sandbox must reject this queued request after initialization.
      worker.postMessage({type:'invoke-request',callId:'offline'});
    });
  `);
  const win = new BrowserWindow({ show: false, webPreferences: {
    sandbox: true, contextIsolation: true, partition: 'lx-smoke', backgroundThrottling: false
  } });
  win.webContents.session.webRequest.onBeforeRequest((req, done) =>
    done({ cancel: /^https?:/i.test(req.url) }));
  win.webContents.on('console-message', event => console.log(event.message));
  await win.loadFile(path.join(dir, 'index.html'));
  const result = await Promise.race([
    win.webContents.executeJavaScript('window.result'),
    new Promise((_, reject) => setTimeout(() => reject(Error('LX startup timed out')), 8000))
  ]);
  assert.deepEqual(result, {type:'invoke-error', id:'offline', opaque:true});
  win.destroy();
  console.log('PASS isolated desktop LX startup, CSP, opaque frame and round trip');
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
