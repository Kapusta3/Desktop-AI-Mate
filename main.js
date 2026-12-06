// Electron main process: прозрачное окно, редактор сцены, трей, горячие клавиши.
const { app, BrowserWindow, globalShortcut, ipcMain, screen, Tray, Menu, nativeImage, shell, dialog, clipboard } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { createDesktopReader, desktopSurfaces } = require('./desktop-windows.js');

const ROOT = __dirname;
const ASSETS = path.join(ROOT, 'assets');
const MODELS = path.join(ASSETS, 'models');
const ANIMS = path.join(ASSETS, 'animations');
const MODS = path.join(ROOT, 'mods');
const CONFIG_PATH = path.join(ROOT, 'config.json');
const SCENE_PATH = path.join(ROOT, 'scene.json');
const PROJECT_IGNORE = new Set(['node_modules', 'dist', '.git']);
const ASSET_EXTENSIONS = new Set(['.vrm', '.fbx', '.anim']);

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
const firstVrmName = () => { const f = listModels()[0]; return f ? path.basename(f) : null; };
let sceneState = (() => {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(SCENE_PATH, 'utf8')); } catch { /* сцены ещё нет */ }
  return normalizeScene(raw, { fallbackModel: firstVrmName(), cameraDefaults: loadConfig().camera });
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

const undoStack = [];
const redoStack = [];

function recordEdit(scope, before, after, group) {
  if (JSON.stringify(before) === JSON.stringify(after)) return false;
  const last = undoStack.at(-1);
  if (group && last?.group === group && last.scope === scope) {
    last.after = after;
    if (JSON.stringify(last.before) === JSON.stringify(after)) undoStack.pop();
  } else {
    undoStack.push({ scope, before, after, group });
    if (undoStack.length > 100) undoStack.shift();
  }
  redoStack.length = 0;
  return true;
}

function stepHistory(redo) {
  const from = redo ? redoStack : undoStack;
  const edit = from.at(-1);
  if (!edit) return;
  const snapshot = redo ? edit.after : edit.before;
  if (edit.scope === 'scene') {
    sceneState = structuredClone(snapshot);
    publishScene();
  } else if (edit.scope === 'file') {
    try {
      moveProjectFile(redo ? edit.before : edit.after, path.dirname(snapshot));
    } catch (error) {
      editorWin?.webContents.send('project-file-error', error.message);
      return;
    }
  } else {
    updatePluginConfig(snapshot);
  }
  from.pop();
  edit.group = null;
  (redo ? undoStack : redoStack).push(edit);
}

function publishScene() {
  persistScene();
  broadcast('scene-changed', sceneState);
}

// ---------- файлы ----------
function listFiles(dir, ext) {
  try {
    return fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(ext)).sort().map(f => path.join(dir, f));
  } catch { return []; }
}
function assetName(file) { return path.basename(file).toLowerCase(); }
function isAssetFile(file) { return ASSET_EXTENSIONS.has(path.extname(file).toLowerCase()); }
function isProjectItem(name, depth) {
  return !name.startsWith('.') && (depth > 0 || !PROJECT_IGNORE.has(name));
}

function listAssetFiles(dir = ROOT, depth = 0) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const assets = [];
  for (const entry of entries) {
    if (!isProjectItem(entry.name, depth)) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) assets.push(...listAssetFiles(file, depth + 1));
    else if (entry.isFile() && isAssetFile(file)) assets.push(file);
  }
  return assets;
}

function uniqueAssets(files, folders) {
  const priority = (file) => {
    const index = folders.indexOf(path.dirname(file));
    return index < 0 ? folders.length : index;
  };
  const seen = new Set();
  return files
    .sort((a, b) => priority(a) - priority(b) || a.localeCompare(b))
    .filter((file) => {
      const name = assetName(file);
      if (seen.has(name)) return false;
      seen.add(name);
      return true;
    });
}

function listModels(files = listAssetFiles()) {
  return uniqueAssets(files.filter((file) => path.extname(file).toLowerCase() === '.vrm'), [MODELS, ASSETS]);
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
function listAnimations(files = listAssetFiles()) {
  return uniqueAssets(files.filter((file) => path.extname(file).toLowerCase() !== '.vrm'), [ANIMS])
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

// Дерево файлов проекта для панели «Проект» (как в Unity): всё, кроме служебных папок
function buildProjectTree(dir = ROOT, depth = 0, budget = { n: 4000 }) {
  const out = [];
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  items.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
  for (const it of items) {
    if (budget.n-- <= 0) break;
    if (!isProjectItem(it.name, depth)) continue;
    const full = path.join(dir, it.name);
    const rel = path.relative(ROOT, full).split(path.sep).join('/');
    if (it.isDirectory()) {
      out.push({ name: it.name, path: full, rel, isDir: true, children: depth < 8 ? buildProjectTree(full, depth + 1, budget) : [] });
    } else {
      let st = null;
      try { st = fs.statSync(full); } catch { /* файл пропал */ }
      out.push({ name: it.name, path: full, rel, isDir: false, size: st?.size ?? 0, mtime: st?.mtimeMs ?? 0 });
    }
  }
  return out;
}

function copyIntoDir(src, destDir, reservedNames) {
  fs.mkdirSync(destDir, { recursive: true });
  const { name, ext } = path.parse(src);
  let dest = path.join(destDir, name + ext);
  if (!path.relative(src, dest)) return dest;
  for (let i = 1; fs.existsSync(dest) || reservedNames?.has(path.basename(dest).toLowerCase()); i++) {
    dest = path.join(destDir, `${name} (${i})${ext}`);
  }
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
  return dest;
}

let win, tray, editorWin;
let editMode = false;
let modelHover = false;
let protectedSeatEdge = null;
let layerTimer;
let lastLayerCheck = 0;
let followedSurface = null;
let mouseIgnored = null;
const desktop = createDesktopReader((row) => {
  if (!followedSurface || !win || win.isDestroyed() || !win.isVisible()) return;
  const { x, y, width, height } = row;
  followFrame(screen.screenToDipRect(null, { x, y, width, height }));
});

function placeOverlay(x, y) {
  if (!win || win.isDestroyed() || dragBase || resizeBase) return;
  const left = Math.round(x), top = Math.round(y);
  // Electron принимает знаковые int32, в том числе у левого и верхнего краёв монитора.
  if (left !== (left | 0) || top !== (top | 0)) return;
  const [lastX, lastY] = win.getPosition();
  if (lastX === left && lastY === top) return;
  modelHover = false;
  updateOverlayPointer();
  win.setBounds({ x: left | 0, y: top | 0 });
  return true;
}

function followFrame(frame) {
  const { fraction, anchorX, anchorY, margin, offset, bottom } = followedSurface;
  const x = frame.x + fraction * frame.width;
  const y = bottom ? frame.y + frame.height : frame.y;
  const display = screen.getAllDisplays().find(({ bounds: d }) => x >= d.x && x < d.x + d.width &&
      y >= d.y + 24 && y <= d.y + d.height + 2);
  if (!display) return;
  const line = Math.min(y, display.bounds.y + display.bounds.height);
  const edge = line - margin;
  const edgeChanged = protectedSeatEdge !== edge;
  protectedSeatEdge = edge;
  const moved = placeOverlay(x - anchorX, line - offset - anchorY);
  if (edgeChanged || moved) win.webContents.send('follow-edge', { id: followedSurface.id, edge });
}

function stopFollowing() {
  followedSurface = null;
  desktop.watch(null);
}

function keepOverlayAboveApps(rows) {
  if (!rows || !win || win.isDestroyed() || !win.isVisible() || Date.now() - lastLayerCheck < 125) return;
  lastLayerCheck = Date.now();
  const id = win.getNativeWindowHandle().readUInt32LE().toString();
  const index = rows.findIndex((r) => r.pid === process.pid && r.id === id);
  if (index < 1) return;
  const overlay = rows[index];
  if (rows.slice(0, index).some((r) => r.pid !== process.pid && r.canSit &&
      r.x < overlay.x + overlay.width && r.x + r.width > overlay.x &&
      r.y < overlay.y + overlay.height && r.y + r.height > overlay.y)) win.moveTop();
}

function reloadAll() {
  win?.webContents.reload();
  editorWin?.webContents.reload();
}

function broadcastAssets() {
  const files = listAssetFiles();
  broadcast('assets-changed', { models: listModels(files), animations: listAnimations(files) });
}

function importAssets(files) {
  const imported = [];
  const skipped = [];
  const reservedNames = new Set(listAssetFiles().map(assetName));
  for (const file of new Set(files)) {
    if (typeof file !== 'string' || !file) continue;
    const ext = path.extname(file).toLowerCase();
    const folder = ext === '.vrm' ? MODELS : ['.fbx', '.anim'].includes(ext) ? ANIMS : null;
    try {
      if (!folder || !path.isAbsolute(file) || !fs.statSync(file).isFile()) {
        skipped.push(path.basename(file));
        continue;
      }
      const copied = copyIntoDir(file, folder, reservedNames);
      reservedNames.add(assetName(copied));
      imported.push(path.relative(ROOT, copied).split(path.sep).join('/'));
    } catch (error) {
      console.error('[import]', file, error.message);
      skipped.push(path.basename(file));
    }
  }
  if (imported.length) broadcastAssets();
  return { imported, skipped };
}

function getProjectPath(value) {
  if (typeof value !== 'string') throw new Error('Некорректный путь');
  const requested = path.resolve(ROOT, value);
  const relative = path.relative(ROOT, requested);
  const parts = relative ? relative.split(path.sep) : [];
  if (path.isAbsolute(relative) || parts.some((name, depth) => !isProjectItem(name, depth))) {
    throw new Error('Путь находится за пределами проекта');
  }
  const real = fs.realpathSync(requested);
  if (path.relative(requested, real)) throw new Error('Путь ведёт через ссылку');
  return real;
}

function moveProjectFile(source, folder) {
  const file = getProjectPath(source);
  const dir = getProjectPath(folder);
  if (!fs.statSync(file).isFile() || !fs.statSync(dir).isDirectory()) throw new Error('Выбери файл и папку');
  const target = path.join(dir, path.basename(file));
  if (!path.relative(file, target)) return { file, target, changed: false };
  if (isAssetFile(file)) {
    const namesakes = listAssetFiles().filter((candidate) => assetName(candidate) === assetName(file));
    if (namesakes.length > 1) {
      const catalog = path.extname(file).toLowerCase() === '.vrm' ? listModels : listAnimations;
      const current = catalog(namesakes)[0];
      const afterMove = catalog(namesakes.map((candidate) => candidate === file ? target : candidate))[0];
      if (afterMove !== (current === file ? target : current)) throw new Error('В проекте есть одноимённый ассет');
    }
  }
  try {
    fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('В папке уже есть файл с этим именем');
    throw error;
  }
  try {
    fs.unlinkSync(file);
  } catch (error) {
    fs.unlinkSync(target);
    throw error;
  }
  if (isAssetFile(file)) broadcastAssets();
  editorWin?.webContents.send('project-file-moved', { file, target });
  return { file, target, changed: true };
}

// Горячая клавиша: переключает анимацию первой модели в сцене
function nextAnimation() {
  const model = sceneState.objects.find(o => o.type === 'model');
  const list = listAnimations().map(p => path.basename(p));
  if (!model || !list.length) return;
  const i = list.indexOf(model.animation);
  const before = structuredClone(sceneState);
  applyOp(sceneState, { op: 'update', id: model.id, patch: { animation: list[(i + 1) % list.length] } }, newId);
  if (recordEdit('scene', before, structuredClone(sceneState))) publishScene();
}

// ---------- режимы и эффекты ----------
function updateOverlayPointer() {
  if (!win || win.isDestroyed()) return;
  const gesture = dragBase || resizeBase;
  let interactive = !!gesture || modelHover || (editMode && protectedSeatEdge === null);
  if (interactive && !gesture && (!editMode || protectedSeatEdge !== null)) {
    const point = screen.getCursorScreenPoint();
    const area = screen.getDisplayNearestPoint(point).workArea;
    interactive = point.x >= area.x && point.x < area.x + area.width &&
      point.y >= area.y && point.y < area.y + area.height &&
      (protectedSeatEdge === null || point.y < protectedSeatEdge);
  }
  if (mouseIgnored === !interactive) return;
  mouseIgnored = !interactive;
  win.setIgnoreMouseEvents(mouseIgnored, { forward: true });
}

function setEditMode(on) {
  editMode = on;
  modelHover = false;
  updateOverlayPointer();
  win.setFocusable(on);
  win.webContents.send('edit-mode', on);
  buildTrayMenu();
}

function pluginConfig() {
  const { effects, disabledMods } = loadConfig();
  return { effects, disabledMods };
}

function updatePluginConfig(next, before = pluginConfig()) {
  saveConfig(next);
  for (const name of new Set([...before.effects, ...next.effects])) {
    const on = next.effects.includes(name);
    if (on !== before.effects.includes(name)) broadcast('toggle-effect', { name, on });
  }
  for (const id of new Set([...before.disabledMods, ...next.disabledMods])) {
    const on = !next.disabledMods.includes(id);
    if (on !== !before.disabledMods.includes(id)) win?.webContents.send('toggle-mod', { id, on });
  }
  broadcast('config-changed', loadConfig());
  buildTrayMenu();
}

function toggleEffect(name, on) {
  const before = pluginConfig();
  const set = new Set(before.effects);
  on ? set.add(name) : set.delete(name);
  const next = { ...before, effects: listEffects().map(e => e.name).filter(n => set.has(n)) };
  if (recordEdit('plugins', before, next)) updatePluginConfig(next, before);
}

function toggleMod(id, on) {
  const before = pluginConfig();
  const set = new Set(before.disabledMods);
  on ? set.delete(id) : set.add(id);
  const next = { ...before, disabledMods: [...set] };
  if (recordEdit('plugins', before, next)) updatePluginConfig(next, before);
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
  if (editorWin) {
    if (editorWin.isMinimized()) editorWin.restore();
    editorWin.show();
    editorWin.focus();
    return;
  }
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

function getOverlaySize() {
  if (!win || win.isDestroyed()) return loadConfig().window;
  const [width, height] = win.getContentSize();
  return { width, height };
}

let lastOverlaySize;
function sendOverlaySize() {
  const size = getOverlaySize();
  if (size.width === lastOverlaySize?.width && size.height === lastOverlaySize?.height) return;
  lastOverlaySize = size;
  editorWin?.webContents.send('overlay-size', size);
}

function createWindow() {
  const cfg = loadConfig();
  const { workArea } = screen.getPrimaryDisplay();
  win = new BrowserWindow({
    width: cfg.window.width, height: cfg.window.height,
    x: workArea.x + workArea.width - cfg.window.width - 20,
    y: workArea.y + workArea.height - cfg.window.height,
    transparent: true, frame: false, hasShadow: false, alwaysOnTop: true, skipTaskbar: true, resizable: false, focusable: false,
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  win.on('resize', sendOverlaySize);
  win.on('hide', () => desktop.watch(null));
  win.on('show', () => { if (followedSurface) desktop.watch(followedSurface.id); });
  win.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'win32') {
    layerTimer = setInterval(async () => {
      if (win && !win.isDestroyed() && win.isVisible() && Date.now() - lastLayerCheck >= 1000) keepOverlayAboveApps(await desktop.read());
    }, 1000);
  }
  updateOverlayPointer();
  win.webContents.on('did-start-loading', () => {
    stopFollowing();
    protectedSeatEdge = null;
    modelHover = false;
    updateOverlayPointer();
  });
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

// Файлы проекта: новый файл в assets сразу виден сцене, панель «Проект» обновляется сама
let projectTimer = null;
let projectAssetsChanged = false;
function watchProject() {
  try {
    fs.watch(ROOT, { recursive: true }, (_ev, filename) => {
      if (!filename) return;
      const first = filename.split(path.sep)[0];
      if (PROJECT_IGNORE.has(first) || first.startsWith('.') || ['scene.json', 'config.json'].includes(filename)) return;
      projectAssetsChanged ||= first === 'assets' || isAssetFile(filename);
      clearTimeout(projectTimer);
      projectTimer = setTimeout(() => {
        if (projectAssetsChanged) broadcastAssets();
        projectAssetsChanged = false;
        editorWin?.webContents.send('project-changed');
      }, 400);
    });
  } catch { /* recursive watch может не поддерживаться */ }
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
  watchProject();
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
  const files = listAssetFiles();
  return {
    config: cfg,
    overlaySize: getOverlaySize(),
    scene: sceneState,
    models: listModels(files),
    animations: listAnimations(files),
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
ipcMain.handle('desktop-surfaces', async (e) => {
  const overlay = win;
  if (!overlay || e.sender !== overlay.webContents || !overlay.isVisible()) return null;
  const rows = await desktop.read();
  if (!rows || overlay.isDestroyed()) return null;
  keepOverlayAboveApps(rows);
  const editorHandle = editorWin?.getNativeWindowHandle();
  const editorId = editorHandle?.readUInt32LE(0).toString();
  return { origin: overlay.getContentBounds(), ...desktopSurfaces(rows, screen, process.pid, editorId) };
});
ipcMain.on('place-overlay', (e, x, y) => {
  if (e.sender === win?.webContents && Number.isFinite(x) && Number.isFinite(y)) placeOverlay(x, y);
});
ipcMain.on('follow-surface', (e, spec) => {
  if (e.sender !== win?.webContents) return;
  if (!spec) { stopFollowing(); return; }
  const { id, fraction, anchorX, anchorY, offset, margin, x, y, width } = spec;
  if (!/^\d+:\d+$/.test(id) || ![fraction, anchorX, anchorY, offset, margin, x, y, width].every(Number.isFinite) ||
      (spec.bottom && !Number.isFinite(spec.height))) return;
  followedSurface = spec;
  followFrame(spec);
  desktop.watch(id);
});
ipcMain.on('seat-edge', (e, edge) => {
  if (e.sender !== win?.webContents) return;
  protectedSeatEdge = Number.isFinite(edge) ? edge : null;
  modelHover = false;
  updateOverlayPointer();
});
ipcMain.on('preview-request', (e, id) => {
  if (e.sender === editorWin?.webContents && editorWin.isVisible() && win && !win.isDestroyed()) win.webContents.send('preview-request', id);
});
ipcMain.on('preview-frame', (e, frame) => {
  if (e.sender === win?.webContents && editorWin) editorWin.webContents.send('preview-frame', frame);
});
ipcMain.on('scene-op', (e, op, group) => {
  const before = structuredClone(sceneState);
  let selectedId;
  for (const action of op.op === 'batch' ? op.operations : [op]) {
    const result = applyOp(sceneState, action, newId);
    if (result.id && (action.op === 'add' || action.op === 'duplicate')) selectedId = result.id;
  }
  const after = structuredClone(sceneState);
  const changed = e.sender === win?.webContents
    ? JSON.stringify(before) !== JSON.stringify(after)
    : recordEdit('scene', before, after, group);
  if (changed) publishScene();
  if (selectedId) e.sender.send('select-object', selectedId);
});
ipcMain.on('scene-history', (e, redo) => {
  if (e.sender === editorWin?.webContents) stepHistory(redo);
});

// Открыть файл проекта / показать в проводнике (только внутри папки проекта)
const insideRoot = (p) => { const r = path.resolve(p); return r === ROOT || r.startsWith(ROOT + path.sep); };
ipcMain.on('open-path', (_e, p) => { if (typeof p === 'string' && insideRoot(p)) shell.openPath(p); });
ipcMain.on('reveal-path', (_e, p) => { if (typeof p === 'string' && insideRoot(p)) shell.showItemInFolder(p); });
ipcMain.handle('list-project', () => ({ root: ROOT, tree: buildProjectTree() }));
ipcMain.handle('move-project-file', (e, source, folder) => {
  if (e.sender !== editorWin?.webContents) return { error: 'Редактор недоступен' };
  try {
    const { file, target, changed } = moveProjectFile(source, folder);
    if (changed) recordEdit('file', file, target);
    return { changed, target };
  } catch (error) {
    return { error: error.message };
  }
});
ipcMain.on('start-project-drag', (e, source) => {
  if (e.sender !== editorWin?.webContents) return;
  try {
    const file = getProjectPath(source);
    if (fs.statSync(file).isFile()) e.sender.startDrag({ file, icon: path.join(ASSETS, 'tray.png') });
  } catch (error) {
    e.sender.send('project-file-error', error.message);
  }
});
ipcMain.on('scene-patch', (_e, patch, group) => {            // значения параметров эффектов и модов
  const before = structuredClone(sceneState);
  for (const scope of ['effects', 'mods']) {
    for (const [name, values] of Object.entries(patch[scope] || {})) {
      sceneState[scope][name] = { ...(sceneState[scope][name] || {}), ...values };
    }
  }
  if (recordEdit('scene', before, structuredClone(sceneState), group)) publishScene();
});

ipcMain.on('config-patch', (_e, patch) => {
  const cfg = loadConfig();
  if (patch.camera) saveConfig({ camera: { ...cfg.camera, ...patch.camera } });
  broadcast('config-changed', loadConfig());
});

ipcMain.on('mod-toggle', (_e, id, on) => toggleMod(id, on));

// Взаимодействие с моделью: клики только по пикселям модели, перетаскивание окна
ipcMain.on('set-interactive', (e, on) => {
  if (e.sender !== win?.webContents) return;
  modelHover = !!on;
  updateOverlayPointer();
});
let dragBase = null;
ipcMain.on('drag-start', () => { stopFollowing(); dragBase = win.getBounds(); });
ipcMain.on('drag-move', (_e, dx, dy) => {
  if (!dragBase) return;
  win.setBounds({ x: Math.round(dragBase.x + dx), y: Math.round(dragBase.y + dy), width: dragBase.width, height: dragBase.height });
});
ipcMain.on('drag-end', () => { dragBase = null; updateOverlayPointer(); });

ipcMain.on('effect-toggle', (_e, name, on) => toggleEffect(name, on));
ipcMain.handle('import-assets', (e, files) => {
  if (e.sender === editorWin?.webContents && Array.isArray(files)) return importAssets(files);
  return { imported: [], skipped: [] };
});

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
  sendOverlaySize();
});
ipcMain.on('resize-end', () => {
  resizeBase = null;
  updateOverlayPointer();
  const { width, height } = win.getBounds();
  saveConfig({ window: { width, height } });
  broadcast('config-changed', loadConfig());
});

app.on('will-quit', () => {
  clearInterval(layerTimer);
  desktop.stop();
  globalShortcut.unregisterAll();
});
app.on('window-all-closed', () => app.quit());
