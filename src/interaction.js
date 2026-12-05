// Взаимодействие мыши с моделью в оверлее:
//  - клики проходят сквозь пустые места и ловятся только на пикселях модели;
//  - перетаскивание модели двигает окно по рабочему столу;
//  - всё это превращается в события для модов: hoverstart, hoverend, click, dragstart, drag, dragend.

export function setupInteraction({ renderer, canvas, bus, bridge }) {
  const THRESHOLD = 4;          // пикселей до начала перетаскивания
  const px = new Uint8Array(4);
  let editing = false;
  let mouse = null;             // последняя позиция курсора в окне
  let pending = false;          // нужно перепроверить, есть ли модель под курсором
  let hit = false;
  let down = null;              // нажатая кнопка: { sx, sy }
  let dragging = false;
  let frame = 0;

  function setHit(v) {
    if (v === hit) return;
    hit = v;
    if (!down && !dragging) bridge.setInteractive(v);
    bus.emit(v ? 'hoverstart' : 'hoverend', {});
  }

  window.addEventListener('mousemove', (e) => { mouse = { x: e.clientX, y: e.clientY }; pending = true; });
  document.addEventListener('mouseleave', () => { mouse = null; pending = true; });

  window.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    // обычный режим — только по пикселям модели; режим редактирования — за любое место окна, кроме уголков ресайза
    const grabbable = editing ? !e.target?.closest?.('.grip') : hit;
    if (!grabbable) return;
    down = { sx: e.screenX, sy: e.screenY };
    try { canvas.setPointerCapture(e.pointerId); } catch { /* не критично */ }
  });

  window.addEventListener('pointermove', (e) => {
    if (!down) return;
    const dx = e.screenX - down.sx, dy = e.screenY - down.sy;
    if (!dragging && Math.hypot(dx, dy) >= THRESHOLD) {
      dragging = true;
      down.sx = e.screenX; down.sy = e.screenY;   // отсчёт от места начала перетаскивания
      bridge.dragStart();
      console.log('[interaction] dragstart');
      bus.emit('dragstart', { x: e.clientX, y: e.clientY });
      return;
    }
    if (dragging) {
      bridge.dragMove(dx, dy);
      bus.emit('drag', { dx, dy });
    }
  });

  function release(e) {
    if (!down) return;
    if (dragging) {
      dragging = false;
      bridge.dragEnd();
      console.log('[interaction] dragend');
      bus.emit('dragend', {});
    } else {
      bus.emit('click', { x: e.clientX, y: e.clientY });
    }
    down = null;
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* не критично */ }
    pending = true;
    if (!hit) bridge.setInteractive(false);
  }
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);

  return {
    setEditing(on) {
      editing = on;
      down = null; dragging = false;
      if (on) { hit = false; } else { hit = false; pending = true; }
    },
    // вызывать сразу после renderer.render(): читаем прозрачность пикселя под курсором
    afterRender() {
      if (editing) return;
      frame++;
      if (mouse && frame % 6 === 0) pending = true;   // модель двигается и без мыши
      if (!pending || down || dragging) return;
      pending = false;
      if (!mouse) { setHit(false); return; }
      const gl = renderer.getContext();
      const ratio = renderer.getPixelRatio();
      const x = Math.floor(mouse.x * ratio);
      const y = gl.drawingBufferHeight - 1 - Math.floor(mouse.y * ratio);
      gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      setHit(px[3] > 8);
    }
  };
}
