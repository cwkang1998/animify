// Gives the studio page the few things only the desktop app knows: where its
// relay and OBS address are, and a way to open the output window.
const { contextBridge, ipcRenderer } = require('electron');

function arg(name) {
  const prefix = `--animify-${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

contextBridge.exposeInMainWorld('animify', {
  isElectron: true,
  relayUrl: arg('relay'),
  outputUrl: arg('output'),
  openOutputWindow: (opts) => ipcRenderer.send('animify:open-output', opts),
});
