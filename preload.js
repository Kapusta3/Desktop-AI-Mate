const { contextBridge, ipcRenderer } = require('electron');
const on = (channel, cb) => ipcRenderer.on(channel, (_e, data) => cb(data));

contextBridge.exposeInMainWorld('overlay', {
  getSetup: () => ipcRenderer.invoke('get-setup'),
  readFile: (p) => ipcRenderer.invoke('read-file', p),
  // сцена и конфиг
  getScene: () => ipcRenderer.invoke('scene-get'),
  patchScene: (patch) => ipcRenderer.send('scene-patch', patch),
  patchConfig: (patch) => ipcRenderer.send('config-patch', patch),
  sceneOp: (op) => ipcRenderer.send('scene-op', op),
  onSceneChanged: (cb) => on('scene-changed', cb),
  onAssetsChanged: (cb) => on('assets-changed', cb),
  onConfigChanged: (cb) => on('config-changed', cb),
  // эффекты, файлы, меню
  modToggle: (id, enabled) => ipcRenderer.send('mod-toggle', id, enabled),
  effectToggle: (name, enabled) => ipcRenderer.send('effect-toggle', name, enabled),
  pickModel: () => ipcRenderer.invoke('pick-model'),
  pickAnimations: () => ipcRenderer.invoke('pick-animations'),
  ctxMenu: (info) => ipcRenderer.send('ctx-menu', info),
  // оверлей
  onEditMode: (cb) => on('edit-mode', cb),
  onToggleEffect: (cb) => on('toggle-effect', cb),
  onToggleMod: (cb) => on('toggle-mod', cb),
  setInteractive: (on) => ipcRenderer.send('set-interactive', on),
  dragStart: () => ipcRenderer.send('drag-start'),
  dragMove: (dx, dy) => ipcRenderer.send('drag-move', dx, dy),
  dragEnd: () => ipcRenderer.send('drag-end'),
  resizeStart: () => ipcRenderer.send('resize-start'),
  resizeMove: (corner, dx, dy) => ipcRenderer.send('resize-move', corner, dx, dy),
  resizeEnd: () => ipcRenderer.send('resize-end')
});
