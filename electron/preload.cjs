// Gives the app page the few things only the desktop app knows: where its
// relay and OBS address are, a way to open the output window, and saving an
// edited character.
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
  loadSettings: () => ipcRenderer.sendSync('animify:settings-load'),
  saveSettings: (json) => ipcRenderer.send('animify:settings-save', json),
  saveCharacter: (id, json) => ipcRenderer.invoke('animify:save-character', id, json),
});
