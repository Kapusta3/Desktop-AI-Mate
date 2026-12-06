const { contextBridge, ipcRenderer, webUtils } = require('electron');
const on = (channel, cb) => ipcRenderer.on(channel, (_e, data) => cb(data));

contextBridge.exposeInMainWorld('overlay', {
  getSetup: () => ipcRenderer.invoke('get-setup'),
  readFile: (p) => ipcRenderer.invoke('read-file', p),
  // сцена и конфиг
  getScene: () => ipcRenderer.invoke('scene-get'),
  patchScene: (patch, group) => ipcRenderer.send('scene-patch', patch, group),
  patchConfig: (patch) => ipcRenderer.send('config-patch', patch),
  sceneOp: (op, group) => ipcRenderer.send('scene-op', op, group),
  sceneHistory: (redo) => ipcRenderer.send('scene-history', redo),
  onSceneChanged: (cb) => on('scene-changed', cb),
  requestPreview: (id) => ipcRenderer.send('preview-request', id),
  onPreviewRequest: (cb) => on('preview-request', cb),
  sendPreview: (frame) => ipcRenderer.send('preview-frame', frame),
  onPreviewFrame: (cb) => on('preview-frame', cb),
  onAssetsChanged: (cb) => on('assets-changed', cb),
  openPath: (p) => ipcRenderer.send('open-path', p),
  revealPath: (p) => ipcRenderer.send('reveal-path', p),
  listProject: () => ipcRenderer.invoke('list-project'),
  moveProjectFile: (source, folder) => ipcRenderer.invoke('move-project-file', source, folder),
  startProjectDrag: (source) => ipcRenderer.send('start-project-drag', source),
  onProjectFileError: (cb) => on('project-file-error', cb),
  onProjectFileMoved: (cb) => on('project-file-moved', cb),
  onProjectChanged: (cb) => on('project-changed', cb),
  onSelectObject: (cb) => on('select-object', cb),
  onConfigChanged: (cb) => on('config-changed', cb),
  onOverlaySize: (cb) => on('overlay-size', cb),
  // эффекты, файлы, меню
  modToggle: (id, enabled) => ipcRenderer.send('mod-toggle', id, enabled),
  effectToggle: (name, enabled) => ipcRenderer.send('effect-toggle', name, enabled),
  importAssets: (files) => ipcRenderer.invoke('import-assets', files.map((file) => webUtils.getPathForFile(file))),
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
