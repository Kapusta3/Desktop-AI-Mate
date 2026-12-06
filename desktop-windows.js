const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function createDesktopReader(onMove) {
  let child;
  let reply;
  let pending;
  let timeout;
  let warned = false;
  let retryAt = 0;
  let watched = null;

  function finish(rows) {
    clearTimeout(timeout);
    const resolve = reply;
    reply = pending = null;
    resolve?.(rows);
  }

  function stop() {
    const processToStop = child;
    child = null;
    processToStop?.kill();
    finish(null);
  }

  function failed(error) {
    if (!warned) console.error('[desktop]', error.message);
    warned = true;
    retryAt = Date.now() + 5000;
    stop();
  }

  function start() {
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const source = fs.readFileSync(path.join(__dirname, 'desktop-windows.ps1'), 'utf8');
    const encoded = Buffer.from(source, 'utf16le').toString('base64');
    const worker = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    child = worker;
    let diagnostic = '';
    worker.stderr.on('data', (data) => { diagnostic = (diagnostic + data.toString()).slice(-2000); });
    worker.on('error', (error) => { if (child === worker) failed(error); });
    worker.on('close', (code) => {
      if (child === worker) failed(new Error(diagnostic.trim() || `PowerShell завершился с кодом ${code}`));
    });
    worker.stdin.on('error', (error) => { if (child === worker) failed(error); });
    if (watched) worker.stdin.write('watch ' + watched + '\n');
    createInterface({ input: worker.stdout }).on('line', (line) => {
      if (child !== worker) return;
      try {
        const rows = JSON.parse(line);
        if (Array.isArray(rows)) finish(rows);
        else if (watched && rows?.id === watched) onMove(rows);
      } catch (error) {
        failed(error);
      }
    });
  }

  return {
    watch(id) {
      if (id === watched) return;
      watched = id;
      child?.stdin.write('watch ' + (id || '0:0') + '\n');
    },
    read() {
      if (process.platform !== 'win32' || Date.now() < retryAt) return Promise.resolve(null);
      if (pending) return pending;
      try {
        if (!child) start();
        pending = new Promise((resolve) => { reply = resolve; });
        timeout = setTimeout(() => failed(new Error('Windows не ответила на запрос списка окон')), 5000);
        child.stdin.write('\n');
        return pending;
      } catch (error) {
        failed(error);
        return Promise.resolve(null);
      }
    },
    stop
  };
}

function desktopSurfaces(rows, screen, ownPid, editorId) {
  const monitors = screen.getAllDisplays();
  const displays = monitors.map(({ bounds }) => bounds);
  const surfaces = [];
  for (const { id, pid, kind, canSit, moving, x, y, width, height } of rows) {
    if (pid === ownPid && id !== editorId) continue;
    const area = screen.screenToDipRect(null, { x, y, width, height });
    // У панели с автоскрытием за экраном остаётся тонкая полоска.
    const visible = displays.some((display) => {
      const overlapX = Math.min(area.x + area.width, display.x + display.width) - Math.max(area.x, display.x);
      const overlapY = Math.min(area.y + area.height, display.y + display.height) - Math.max(area.y, display.y);
      return overlapX >= 8 && overlapY >= 8;
    });
    if (!visible) continue;
    const monitor = screen.getDisplayMatching(area);
    const work = monitor.workArea, bounds = monitor.bounds;
    const fillsWorkArea = area.x <= work.x + 2 && area.y <= work.y + 2 &&
      area.x + area.width >= work.x + work.width - 2 && area.y + area.height >= work.y + work.height - 2;
    const bottom = kind === 'window' && (fillsWorkArea || area.y < bounds.y + 24);
    surfaces.push({ id: `${pid}:${id}`, kind, canSit, occludes: canSit, moving, bottom, ...area });
  }
  return { displays, surfaces };
}

module.exports = { createDesktopReader, desktopSurfaces };
