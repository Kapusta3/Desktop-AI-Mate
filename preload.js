const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlay', {
  getSetup: () => ipcRenderer.invoke('get-setup'),
  readFile: (p) => ipcRenderer.invoke('read-file', p),
  onEditMode: (cb) => ipcRenderer.on('edit-mode', (_e, on) => cb(on)),
  onNextAnimation: (cb) => ipcRenderer.on('next-animation', () => cb()),
  resizeStart: () => ipcRenderer.send('resize-start'),
  resizeMove: (corner, dx, dy) => ipcRenderer.send('resize-move', corner, dx, dy),
  resizeEnd: () => ipcRenderer.send('resize-end'),
  getScene: () => ipcRenderer.invoke('scene-get'),
  patchScene: (patch) => ipcRenderer.send('scene-patch', patch),
  onSceneChanged: (cb) => ipcRenderer.on('scene-changed', (_e, s) => cb(s)),
  onToggleEffect: (cb) => ipcRenderer.on('toggle-effect', (_e, data) => cb(data))
});
