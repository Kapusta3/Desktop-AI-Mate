// Electron main process: прозрачное окно поверх всего, click-through, трей, горячие клавиши.
const { app, BrowserWindow, globalShortcut, ipcMain, screen, Tray, Menu, nativeImage, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const DEFAULT_CONFIG = {
  window: { width: 520, height: 720 },
  renderScale: 0.5,
  effects: ['ps1'],
  camera: { fov: 30, distance: 3.2, height: 1.0 },
  autoPlay: true
};

// Только один экземпляр приложения
if (!app.requestSingleInstanceLock()) app.quit();

function readRawConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}
function loadConfig() { return { ...DEFAULT_CONFIG, ...readRawConfig() }; }
function saveConfig(patch) {
  const next = { ...readRawConfig(), ...patch };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2));
}

function listFiles(dir, ext) {
  try {
    return fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(ext)).sort()
      .map(f => path.join(dir, f));
  } catch { return []; }
}

// Все эффекты из папки effects/ (файлы, начинающиеся с "_", — шаблоны, их пропускаем)
function listEffects() {
  return listFiles(path.join(ROOT, 'effects'), '.js')
    .filter(p => !path.basename(p).startsWith('_'))
    .map(p => ({ name: path.basename(p, '.js'), url: pathToFileURL(p).href }));
}

const SCENE_PATH = path.join(ROOT, 'scene.json');
const DEFAULT_SCENE = { model: { position: [0, 0, 0], rotationY: 0, scale: 1 } };
let sceneState = (() => {
  try { const s = JSON.parse(fs.readFileSync(SCENE_PATH, 'utf8')); return { model: { ...DEFAULT_SCENE.model, ...s.model } }; }
  catch { return JSON.parse(JSON.stringify(DEFAULT_SCENE)); }
})();
let sceneSaveTimer = null;
function persistScene() {
  clearTimeout(sceneSaveTimer);
  sceneSaveTimer = setTimeout(() => fs.writeFileSync(SCENE_PATH, JSON.stringify(sceneState, null, 2)), 300);
}

let win, tray, editorWin;
let editMode = false;

function setEditMode(on) {
  editMode = on;
  win.setIgnoreMouseEvents(!on, { forward: true });
  win.setFocusable(on);
  win.webContents.send('edit-mode', on);
  buildTrayMenu();
}

function toggleEffect(name, on) {
  const cfg = loadConfig();
  const set = new Set(cfg.effects);
  on ? set.add(name) : set.delete(name);
  const ordered = listEffects().map(e => e.name).filter(n => set.has(n));
  saveConfig({ effects: ordered });
  win.webContents.send('toggle-effect', { name, on });
  buildTrayMenu();
}

function autostartEnabled() {
  return app.getLoginItemSettings({ path: process.execPath, args: [ROOT] }).openAtLogin;
}
function setAutostart(on) {
  app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: [ROOT] });
  buildTrayMenu();
}

function openEditor() {
  if (editorWin) { editorWin.show(); editorWin.focus(); return; }
  editorWin = new BrowserWindow({
    width: 1200, height: 760, title: 'VRM Overlay — редактор сцены',
    backgroundColor: '#1e1e1e', autoHideMenuBar: true,
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  editorWin.loadFile(path.join(ROOT, 'editor.html'));
  editorWin.webContents.on('console-message', (...args) => {
    const msg = typeof args[0]?.message === 'string' ? args[0].message : args[2];
    console.log('[editor]', msg);
  });
  editorWin.on('closed', () => { editorWin = null; });
}

function buildTrayMenu() {
  if (!tray) return;
  const enabled = new Set(loadConfig().effects);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: win.isVisible() ? 'Скрыть' : 'Показать',
      click: () => { win.isVisible() ? win.hide() : win.showInactive(); buildTrayMenu(); } },
    { label: 'Режим редактирования (Ctrl+Alt+E)', type: 'checkbox', checked: editMode,
      click: () => setEditMode(!editMode) },
    { label: 'Следующая анимация (Ctrl+Alt+→)', click: () => win.webContents.send('next-animation') },
    { label: 'Редактор сцены… (Ctrl+Alt+S)', click: openEditor },
    { label: 'Эффекты', submenu: listEffects().map(({ name }) => ({
        label: name, type: 'checkbox', checked: enabled.has(name),
        click: (item) => toggleEffect(name, item.checked)
      })).concat(listEffects().length ? [] : [{ label: '(нет эффектов)', enabled: false }]) },
    { type: 'separator' },
    { label: 'Автозапуск с Windows', type: 'checkbox', checked: autostartEnabled(),
      click: (item) => setAutostart(item.checked) },
    { label: 'Перезагрузить (Ctrl+Alt+R)', click: () => win.webContents.reload() },
    { label: 'Папка с моделью и анимациями', click: () => shell.openPath(path.join(ROOT, 'assets')) },
    { label: 'Папка с эффектами', click: () => shell.openPath(path.join(ROOT, 'effects')) },
    { type: 'separator' },
    { label: 'Выход (Ctrl+Alt+Q)', click: () => app.quit() }
  ]));
}

function createTray() {
  let icon = nativeImage.createFromPath(path.join(ROOT, 'assets', 'tray.png'));
  if (icon.isEmpty()) icon = nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('VRM Overlay');
  tray.on('click', () => { win.isVisible() ? win.hide() : win.showInactive(); buildTrayMenu(); });
  buildTrayMenu();
}

function createWindow() {
  const cfg = loadConfig();
  const { workArea } = screen.getPrimaryDisplay();
  win = new BrowserWindow({
    width: cfg.window.width,
    height: cfg.window.height,
    x: workArea.x + workArea.width - cfg.window.width - 20,
    y: workArea.y + workArea.height - cfg.window.height,
    transparent: true,
    frame: false,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile(path.join(ROOT, 'index.html'));
  // Логи рендерера → в терминал (если он есть)
  win.webContents.on('console-message', (...args) => {
    const msg = typeof args[0]?.message === 'string' ? args[0].message : args[2];
    console.log('[renderer]', msg);
  });
  win.webContents.once('did-finish-load', () => setEditMode(false));
}

app.whenReady().then(() => {
  createWindow();
  createTray();

  globalShortcut.register('Control+Alt+E', () => setEditMode(!editMode));
  globalShortcut.register('Control+Alt+Right', () => win.webContents.send('next-animation'));
  globalShortcut.register('Control+Alt+R', () => win.webContents.reload());
  globalShortcut.register('Control+Alt+S', openEditor);
  globalShortcut.register('Control+Alt+Q', () => app.quit());
});

app.on('second-instance', () => { if (win && !win.isVisible()) win.showInactive(); });

ipcMain.handle('get-setup', () => {
  const cfg = loadConfig();
  const assets = path.join(ROOT, 'assets');
  return {
    config: cfg,
    scene: sceneState,
    model: listFiles(assets, '.vrm')[0] || null,
    animations: listFiles(path.join(assets, 'animations'), '.fbx'),
    availableEffects: listEffects(),
    enabledEffects: cfg.effects
  };
});

ipcMain.handle('read-file', (_e, p) => {
  const buf = fs.readFileSync(p);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
});

// Состояние сцены — единый источник правды для оверлея и редактора
ipcMain.handle('scene-get', () => sceneState);
ipcMain.on('scene-patch', (_e, patch) => {
  if (patch?.model) sceneState.model = { ...sceneState.model, ...patch.model };
  persistScene();
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('scene-changed', sceneState);
});

// Ресайз мышью: у прозрачного окна без рамки нативного ресайза нет, поэтому двигаем границы сами
let resizeBase = null;
ipcMain.on('resize-start', () => { resizeBase = win.getBounds(); });
ipcMain.on('resize-move', (_e, corner, dx, dy) => {
  if (!resizeBase) return;
  const MIN = 200;
  let { x, y, width, height } = resizeBase;
  if (corner.includes('r')) width = Math.max(MIN, resizeBase.width + dx);
  if (corner.includes('l')) { width = Math.max(MIN, resizeBase.width - dx); x = resizeBase.x + resizeBase.width - width; }
  if (corner.includes('b')) height = Math.max(MIN, resizeBase.height + dy);
  if (corner.includes('t')) { height = Math.max(MIN, resizeBase.height - dy); y = resizeBase.y + resizeBase.height - height; }
  win.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
});
ipcMain.on('resize-end', () => {
  resizeBase = null;
  const { width, height } = win.getBounds();
  saveConfig({ window: { width, height } });   // запоминаем размер для следующего запуска
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
