// Electron main process: прозрачное окно, редактор сцены, трей, горячие клавиши.
const { app, BrowserWindow, globalShortcut, ipcMain, screen, Tray, Menu, nativeImage, shell, dialog, clipboard } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = __dirname;
const ASSETS = path.join(ROOT, 'assets');
const ANIMS = path.join(ASSETS, 'animations');
const MODS = path.join(ROOT, 'mods');
const CONFIG_PATH = path.join(ROOT, 'config.json');
const SCENE_PATH = path.join(ROOT, 'scene.json');

const DEFAULT_CONFIG = {
  window: { width: 520, height: 720 },
  renderScale: 0.5,
  effects: ['ps1'],
  disabledMods: [],
  muscleFlip: [],      // Humanoid .anim: имена мышц, у которых нужно инвертировать направление, например ["Left Arm Front-Back"]
  muscleScale: {},     // Humanoid .anim: множители углов, например {"Left Forearm Stretch": 1.5}
  rootMotionXZ: true,  // Humanoid .anim: применять смещение корпуса по X/Z (false — только высота)
  unityAxis: 'auto',   // для .anim из Unity: 'auto' | 'x' | 'z' (если модель выглядит зеркальной — попробуй другое значение)
  camera: { fov: 30, distance: 3.2, height: 1.0, autoFit: true, fitMargin: 1.15 },
  autoPlay: true
};

if (!app.requestSingleInstanceLock()) app.quit();

// ---------- конфиг ----------
function readRawConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}
function loadConfig() {
  const raw = readRawConfig();
  return { ...DEFAULT_CONFIG, ...raw, camera: { ...DEFAULT_CONFIG.camera, ...(raw.camera || {}) } };
}
function saveConfig(patch) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...readRawConfig(), ...patch }, null, 2));
}

// ---------- состояние сцены (единый источник правды для оверлея и редактора) ----------
// Объекты сцены (модели, группы, иерархия) и операции над ними — в scene-model.js
const { normalizeScene, applyOp } = require('./scene-model.js');
const firstVrmName = () => { const f = listFiles(ASSETS, '.vrm')[0]; return f ? path.basename(f) : null; };
let sceneState = (() => {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(SCENE_PATH, 'utf8')); } catch { /* сцены ещё нет */ }
  return normalizeScene(raw, { fallbackModel: firstVrmName() });
})();
let idCounter = 0;
const newId = () => `o${Date.now().toString(36)}${(idCounter++).toString(36)}`;
let sceneSaveTimer = null;
function persistScene() {
  clearTimeout(sceneSaveTimer);
  sceneSaveTimer = setTimeout(() => fs.writeFileSync(SCENE_PATH, JSON.stringify(sceneState, null, 2)), 300);
}
function broadcast(channel, data) {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(channel, data);
}

// ---------- файлы ----------
function listFiles(dir, ext) {
  try {
    return fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(ext)).sort().map(f => path.join(dir, f));
  } catch { return []; }
}
function listEffects() {
  return listFiles(path.join(ROOT, 'effects'), '.js')
    .filter(p => !path.basename(p).startsWith('_'))
    .map(p => ({ name: path.basename(p, '.js'), url: pathToFileURL(p).href, file: p }));
}
// Моды: mods/имя.js или mods/имя/index.js (всё, что начинается с "_", — шаблоны и заготовки)
function listMods() {
  const out = [];
  try {
    for (const entry of fs.readdirSync(MODS, { withFileTypes: true })) {
      if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
      if (entry.isFile() && entry.name.endsWith('.js')) {
        const file = path.join(MODS, entry.name);
        out.push({ id: path.basename(entry.name, '.js'), file, url: pathToFileURL(file).href });
      } else if (entry.isDirectory()) {
        const file = path.join(MODS, entry.name, 'index.js');
        if (fs.existsSync(file)) out.push({ id: entry.name, file, url: pathToFileURL(file).href });
      }
    }
  } catch { /* папки mods ещё нет */ }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

// Анимации: Mixamo (.fbx) и Unity (.anim)
function listAnimations() {
  return [...listFiles(ANIMS, '.fbx'), ...listFiles(ANIMS, '.anim')]
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

function copyIntoDir(src, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const { name, ext } = path.parse(src);
  let dest = path.join(destDir, name + ext);
  if (path.resolve(src) === path.resolve(dest)) return dest;
  for (let i = 1; fs.existsSync(dest); i++) dest = path.join(destDir, `${name} (${i})${ext}`);
  fs.copyFileSync(src, dest);
  return dest;
}

let win, tray, editorWin;
let editMode = false;

function reloadAll() {
  win?.webContents.reload();
  editorWin?.webContents.reload();
}

function broadcastAssets() {
  broadcast('assets-changed', { models: listFiles(ASSETS, '.vrm'), animations: listAnimations() });
}

// Импорт модели: копируется в assets/ и сразу появляется в сцене
async function pickModel(parent) {
  const r = await dialog.showOpenDialog(parent, {
    title: 'Выбери модель VRM', properties: ['openFile'], filters: [{ name: 'VRM', extensions: ['vrm'] }]
  });
  if (r.canceled || !r.filePaths[0]) return false;
  const file = path.basename(copyIntoDir(r.filePaths[0], ASSETS));
  applyOp(sceneState, { op: 'add', object: { type: 'model', file } }, newId);
  persistScene();
  broadcastAssets();
  broadcast('scene-changed', sceneState);
  return true;
}

async function pickAnimations(parent) {
  const r = await dialog.showOpenDialog(parent, {
    title: 'Выбери анимации (Mixamo .fbx или Unity .anim)', properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Анимации', extensions: ['fbx', 'anim'] }]
  });
  if (r.canceled || !r.filePaths.length) return false;
  r.filePaths.forEach(p => copyIntoDir(p, ANIMS));   // какую анимацию играть, выбираешь сам: редактор → модель → «Анимация»
  broadcastAssets();
  return true;
}

// Горячая клавиша: переключает анимацию первой модели в сцене
function nextAnimation() {
  const model = sceneState.objects.find(o => o.type === 'model');
  const list = listAnimations().map(p => path.basename(p));
  if (!model || !list.length) return;
  const i = list.indexOf(model.animation);
  applyOp(sceneState, { op: 'update', id: model.id, patch: { animation: list[(i + 1) % list.length] } }, newId);
  persistScene();
  broadcast('scene-changed', sceneState);
}

// ---------- режимы и эффекты ----------
function setEditMode(on) {
  editMode = on;
  win.setIgnoreMouseEvents(!on, { forward: true });
  win.setFocusable(on);
  win.webContents.send('edit-mode', on);
  buildTrayMenu();
}

function toggleEffect(name, on) {
  const set = new Set(loadConfig().effects);
  on ? set.add(name) : set.delete(name);
  saveConfig({ effects: listEffects().map(e => e.name).filter(n => set.has(n)) });
  for (const w of [win, editorWin]) w?.webContents.send('toggle-effect', { name, on });
  editorWin?.webContents.send('config-changed', loadConfig());
  buildTrayMenu();
}

function toggleMod(id, on) {
  const set = new Set(loadConfig().disabledMods);
  on ? set.delete(id) : set.add(id);
  saveConfig({ disabledMods: [...set] });
  win.webContents.send('toggle-mod', { id, on });
  editorWin?.webContents.send('config-changed', loadConfig());
  buildTrayMenu();
}

function autostartEnabled() {
  return app.getLoginItemSettings({ path: process.execPath, args: [ROOT] }).openAtLogin;
}
function setAutostart(on) {
  app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: [ROOT] });
  buildTrayMenu();
}

// ---------- окна ----------
function openEditor() {
  if (editorWin) { editorWin.show(); editorWin.focus(); return; }
  editorWin = new BrowserWindow({
    width: 1280, height: 800, title: 'VRM Overlay — редактор сцены',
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
  const effects = listEffects();
  const mods = listMods();
  const disabledMods = new Set(loadConfig().disabledMods);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: win.isVisible() ? 'Скрыть' : 'Показать',
      click: () => { win.isVisible() ? win.hide() : win.showInactive(); buildTrayMenu(); } },
    { label: 'Редактор сцены… (Ctrl+Alt+S)', click: openEditor },
    { label: 'Режим редактирования (Ctrl+Alt+E)', type: 'checkbox', checked: editMode, click: () => setEditMode(!editMode) },
    { label: 'Следующая анимация (Ctrl+Alt+→)', click: nextAnimation },
    { label: 'Эффекты', submenu: effects.length
        ? effects.map(({ name }) => ({ label: name, type: 'checkbox', checked: enabled.has(name),
            click: (item) => toggleEffect(name, item.checked) }))
        : [{ label: '(нет эффектов)', enabled: false }] },
    { label: 'Моды', submenu: [
        ...(mods.length
          ? mods.map(({ id }) => ({ label: id, type: 'checkbox', checked: !disabledMods.has(id),
              click: (item) => toggleMod(id, item.checked) }))
          : [{ label: '(нет модов)', enabled: false }]),
        { type: 'separator' },
        { label: 'Открыть папку модов', click: () => shell.openPath(MODS) }
      ] },
    { type: 'separator' },
    { label: 'Автозапуск с Windows', type: 'checkbox', checked: autostartEnabled(), click: (item) => setAutostart(item.checked) },
    { label: 'Перезагрузить (Ctrl+Alt+R)', click: reloadAll },
    { label: 'Папка с моделью и анимациями', click: () => shell.openPath(ASSETS) },
    { label: 'Папка с эффектами', click: () => shell.openPath(path.join(ROOT, 'effects')) },
    { type: 'separator' },
    { label: 'Выход (Ctrl+Alt+Q)', click: () => app.quit() }
  ]));
}

function createTray() {
  let icon = nativeImage.createFromPath(path.join(ASSETS, 'tray.png'));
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
    width: cfg.window.width, height: cfg.window.height,
    x: workArea.x + workArea.width - cfg.window.width - 20,
    y: workArea.y + workArea.height - cfg.window.height,
    transparent: true, frame: false, hasShadow: false, alwaysOnTop: true, skipTaskbar: true, resizable: false,
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile(path.join(ROOT, 'index.html'));
  win.webContents.on('console-message', (...args) => {
    const msg = typeof args[0]?.message === 'string' ? args[0].message : args[2];
    console.log('[renderer]', msg);
  });
  win.webContents.on('did-finish-load', () => setEditMode(editMode));   // и после перезагрузки страницы
}

// Горячая перезагрузка: сохранил файл эффекта — оверлей и редактор обновились
let fxReloadTimer = null;
function watchEffects() {
  try {
    fs.watch(path.join(ROOT, 'effects'), (_ev, filename) => {
      if (!filename || !filename.endsWith('.js') || filename.startsWith('_')) return;
      clearTimeout(fxReloadTimer);
      fxReloadTimer = setTimeout(reloadAll, 500);
    });
  } catch { /* папки нет — не страшно */ }
}

function watchMods() {
  try {
    fs.mkdirSync(MODS, { recursive: true });
    fs.watch(MODS, { recursive: true }, (_ev, filename) => {
      if (!filename || !filename.endsWith('.js') || path.basename(filename).startsWith('_')) return;
      clearTimeout(fxReloadTimer);
      fxReloadTimer = setTimeout(reloadAll, 500);
    });
  } catch { /* recursive watch может не поддерживаться — тогда Ctrl+Alt+R */ }
}

app.whenReady().then(() => {
  createWindow();
  createTray();
  watchEffects();
  watchMods();
  globalShortcut.register('Control+Alt+E', () => setEditMode(!editMode));
  globalShortcut.register('Control+Alt+S', openEditor);
  globalShortcut.register('Control+Alt+Right', nextAnimation);
  globalShortcut.register('Control+Alt+R', reloadAll);
  globalShortcut.register('Control+Alt+Q', () => app.quit());
});

app.on('second-instance', () => { if (win && !win.isVisible()) win.showInactive(); });

// ---------- IPC ----------
ipcMain.handle('get-setup', () => {
  const cfg = loadConfig();
  return {
    config: cfg,
    scene: sceneState,
    models: listFiles(ASSETS, '.vrm'),
    animations: listAnimations(),
    availableEffects: listEffects(),
    availableMods: listMods(),
    enabledEffects: cfg.effects
  };
});

ipcMain.handle('read-file', (_e, p) => {
  const buf = fs.readFileSync(p);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
});

ipcMain.handle('scene-get', () => sceneState);
ipcMain.on('scene-op', (_e, op) => {
  if (applyOp(sceneState, op, newId).changed) {
    persistScene();
    broadcast('scene-changed', sceneState);
  }
});
ipcMain.on('scene-patch', (_e, patch) => {            // значения параметров эффектов и модов
  for (const scope of ['effects', 'mods']) {
    for (const [name, values] of Object.entries(patch[scope] || {})) {
      sceneState[scope][name] = { ...(sceneState[scope][name] || {}), ...values };
    }
  }
  persistScene();
  broadcast('scene-changed', sceneState);
});

ipcMain.on('config-patch', (_e, patch) => {
  const cfg = loadConfig();
  if (patch.camera) saveConfig({ camera: { ...cfg.camera, ...patch.camera } });
  broadcast('config-changed', loadConfig());
});

ipcMain.on('mod-toggle', (_e, id, on) => toggleMod(id, on));

// Взаимодействие с моделью: клики только по пикселям модели, перетаскивание окна
ipcMain.on('set-interactive', (_e, on) => { if (!editMode) win.setIgnoreMouseEvents(!on, { forward: true }); });
let dragBase = null;
ipcMain.on('drag-start', () => { dragBase = win.getBounds(); });
ipcMain.on('drag-move', (_e, dx, dy) => {
  if (!dragBase) return;
  win.setBounds({ x: Math.round(dragBase.x + dx), y: Math.round(dragBase.y + dy), width: dragBase.width, height: dragBase.height });
});
ipcMain.on('drag-end', () => { dragBase = null; });

ipcMain.on('effect-toggle', (_e, name, on) => toggleEffect(name, on));
ipcMain.handle('pick-model', (e) => pickModel(BrowserWindow.fromWebContents(e.sender)));
ipcMain.handle('pick-animations', (e) => pickAnimations(BrowserWindow.fromWebContents(e.sender)));

// Открыть файл в выбранной программе
function runWith(command, file) {
  const c = spawn(`${command} "${file}"`, { shell: true, detached: true, stdio: 'ignore', windowsHide: true });
  c.on('exit', (code) => {
    if (code) dialog.showMessageBox({ type: 'warning', message: 'Не удалось открыть файл этой программой.',
      detail: 'Попробуй пункт «Выбрать программу…» или «Открыть по умолчанию».' });
  });
  c.on('error', () => {});
  c.unref();
}

ipcMain.on('ctx-menu', (e, info) => {
  const parent = BrowserWindow.fromWebContents(e.sender);
  const file = info.path;
  const t = [];
  if ((info.kind === 'effect' || info.kind === 'mod') && file) {
    t.push(
      { label: 'Открыть в VS Code', click: () => runWith('code', file) },
      ...(process.platform === 'win32' ? [{ label: 'Открыть в Блокноте', click: () => runWith('notepad.exe', file) }] : []),
      { label: 'Открыть в программе по умолчанию', click: () => shell.openPath(file) },
      { label: 'Выбрать программу…', click: async () => {
          const r = await dialog.showOpenDialog(parent, { title: 'Чем открыть?', properties: ['openFile'],
            filters: [{ name: 'Программы', extensions: ['exe', 'cmd', 'bat'] }, { name: 'Все файлы', extensions: ['*'] }] });
          if (!r.canceled && r.filePaths[0]) runWith(`"${r.filePaths[0]}"`, file);
        } },
      { type: 'separator' },
      { label: 'Применить изменения (перезагрузить)', click: reloadAll }
    );
  }
  if (file) {
    if (t.length) t.push({ type: 'separator' });
    t.push({ label: 'Показать в папке', click: () => shell.showItemInFolder(file) },
           { label: 'Скопировать путь', click: () => clipboard.writeText(file) });
  }
  if (t.length) Menu.buildFromTemplate(t).popup({ window: parent });
});

// Ресайз оверлея мышью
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
  saveConfig({ window: { width, height } });
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
