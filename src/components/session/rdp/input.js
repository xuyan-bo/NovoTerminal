import { api } from '@/src/store';
import { InputTransaction, DeviceEvent } from 'ironrdp-wasm';

// keyboard `e.code` → IronRDP scancode (set-top boxes style scancodes), ported
// from the ironrdp-wasm example.
const SCANCODE_MAP = {
  'Escape': 0x01, 'Digit1': 0x02, 'Digit2': 0x03, 'Digit3': 0x04,
  'Digit4': 0x05, 'Digit5': 0x06, 'Digit6': 0x07, 'Digit7': 0x08,
  'Digit8': 0x09, 'Digit9': 0x0A, 'Digit0': 0x0B, 'Minus': 0x0C,
  'Equal': 0x0D, 'Backspace': 0x0E, 'Tab': 0x0F,
  'KeyQ': 0x10, 'KeyW': 0x11, 'KeyE': 0x12, 'KeyR': 0x13,
  'KeyT': 0x14, 'KeyY': 0x15, 'KeyU': 0x16, 'KeyI': 0x17,
  'KeyO': 0x18, 'KeyP': 0x19, 'BracketLeft': 0x1A, 'BracketRight': 0x1B,
  'Enter': 0x1C, 'ControlLeft': 0x1D,
  'KeyA': 0x1E, 'KeyS': 0x1F, 'KeyD': 0x20, 'KeyF': 0x21,
  'KeyG': 0x22, 'KeyH': 0x23, 'KeyJ': 0x24, 'KeyK': 0x25,
  'KeyL': 0x26, 'Semicolon': 0x27, 'Quote': 0x28, 'Backquote': 0x29,
  'ShiftLeft': 0x2A, 'Backslash': 0x2B,
  'KeyZ': 0x2C, 'KeyX': 0x2D, 'KeyC': 0x2E, 'KeyV': 0x2F,
  'KeyB': 0x30, 'KeyN': 0x31, 'KeyM': 0x32, 'Comma': 0x33,
  'Period': 0x34, 'Slash': 0x35, 'ShiftRight': 0x36,
  'NumpadMultiply': 0x37, 'AltLeft': 0x38, 'Space': 0x39,
  'CapsLock': 0x3A,
  'F1': 0x3B, 'F2': 0x3C, 'F3': 0x3D, 'F4': 0x3E,
  'F5': 0x3F, 'F6': 0x40, 'F7': 0x41, 'F8': 0x42,
  'F9': 0x43, 'F10': 0x44,
  'NumLock': 0x45, 'ScrollLock': 0x46,
  'Numpad7': 0x47, 'Numpad8': 0x48, 'Numpad9': 0x49,
  'NumpadSubtract': 0x4A, 'Numpad4': 0x4B, 'Numpad5': 0x4C,
  'Numpad6': 0x4D, 'NumpadAdd': 0x4E, 'Numpad1': 0x4F,
  'Numpad2': 0x50, 'Numpad3': 0x51, 'Numpad0': 0x52,
  'NumpadDecimal': 0x53,
  'F11': 0x57, 'F12': 0x58,
  'NumpadEnter': 0xE01C, 'ControlRight': 0xE01D,
  'NumpadDivide': 0xE035, 'PrintScreen': 0xE037,
  'AltRight': 0xE038, 'Home': 0xE047, 'ArrowUp': 0xE048,
  'PageUp': 0xE049, 'ArrowLeft': 0xE04B, 'ArrowRight': 0xE04D,
  'End': 0xE04F, 'ArrowDown': 0xE050, 'PageDown': 0xE051,
  'Insert': 0xE052, 'Delete': 0xE053,
  'MetaLeft': 0xE05B, 'MetaRight': 0xE05C, 'ContextMenu': 0xE05D,
  'Pause': 0xE11D45,
};
const LOCK_KEYS = new Set(['CapsLock', 'NumLock', 'ScrollLock']);

export default {
  // Send a single device input transaction to ironrdp-wasm.
  _sendInput(makeEvent) {
    const session = this.session;
    if (!session) return;
    try {
      const tx = new InputTransaction();
      tx.addEvent(makeEvent());
      session.applyInputs(tx);
    } catch (_) {
      // Suppress frequent mouse/keyboard errors.
    }
  },

  _sendKey(code, down) {
    const scancode = SCANCODE_MAP[code];
    if (scancode === null || scancode === undefined) return;
    this._sendInput(() =>
      down ? DeviceEvent.keyPressed(scancode) : DeviceEvent.keyReleased(scancode)
    );
  },

  _sendMouseButton(button, down) {
    this._sendInput(() =>
      down ? DeviceEvent.mouseButtonPressed(button) : DeviceEvent.mouseButtonReleased(button)
    );
  },

  _sendMouseMove(x, y) {
    this._sendInput(() => DeviceEvent.mouseMove(x, y));
  },

  _sendWheel(vertical, amount) {
    this._sendInput(() => DeviceEvent.wheelRotations(vertical, amount, 1));
  },

  setupInput(canvas, session) {
    if (this._disposeInput) this._disposeInput();
    const host = canvas.ownerDocument.defaultView;
    const pressedButtons = new Set();
    let pendingPoint = null;
    let moveFrame = null;
    let lastLockState;
    let lockSyncFailed = false;
    const syncLockKeys = (e) => {
      const scroll = e.getModifierState('ScrollLock');
      const num = e.getModifierState('NumLock');
      const caps = e.getModifierState('CapsLock');
      const state = `${scroll}:${num}:${caps}`;
      if (state === lastLockState) return;
      try {
        session.synchronizeLockKeys(scroll, num, caps, false);
        lastLockState = state;
        lockSyncFailed = false;
      } catch (_) {
        if (!lockSyncFailed) {
          lockSyncFailed = true;
          api.logWrite?.({
            level: 'warn', source: 'rdp', message: 'rdp lock key synchronization failed',
            meta: { sessionId: this.liveSessionId },
          })?.catch(() => {});
        }
      }
    };
    const onKey = (down) => (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.session !== session) return;
      const lockKey = LOCK_KEYS.has(e.code);
      // 普通键发送前先对齐状态，锁键自身则等 keyup 读取切换后的状态。
      if (down && !lockKey) syncLockKeys(e);
      this._sendKey(e.code, down);
      if (!down && lockKey) {
        lastLockState = undefined;
        syncLockKeys(e);
      }
    };
    const onKeyDown = onKey(true);
    const onKeyUp = onKey(false);
    const cancelMove = () => {
      if (moveFrame !== null) host.cancelAnimationFrame(moveFrame);
      moveFrame = null;
      pendingPoint = null;
    };
    const onBlur = () => {
      cancelMove();
      pressedButtons.clear();
      if (this.session !== session) return;
      lastLockState = undefined;
      // 失焦时不会有 keyup，锁在远端的按键要在这里放开。
      try {
        session.releaseAllInputs();
      } catch (_) {}
    };
    const sendPoint = (x, y) => {
      if (this.session !== session) return;
      if (!canvas.width || !canvas.height) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      this._sendMouseMove(
        Math.min(canvas.width - 1, Math.max(0, Math.round((x - rect.left) * scaleX))),
        Math.min(canvas.height - 1, Math.max(0, Math.round((y - rect.top) * scaleY)))
      );
    };
    const flushMove = () => {
      const point = pendingPoint;
      cancelMove();
      if (point) sendPoint(point.x, point.y);
    };
    const onMouseMove = (e) => {
      if (this.session !== session) return;
      pendingPoint = { x: e.clientX, y: e.clientY };
      if (moveFrame === null) moveFrame = host.requestAnimationFrame(flushMove);
    };
    const onMouseDown = (e) => {
      e.preventDefault();
      canvas.focus();
      if (this.session !== session) return;
      syncLockKeys(e);
      cancelMove();
      sendPoint(e.clientX, e.clientY);
      pressedButtons.add(e.button);
      this._sendMouseButton(e.button, true);
    };
    const onMouseUp = (e) => {
      if (this.session !== session || !pressedButtons.delete(e.button)) return;
      if (e.target === canvas) e.preventDefault();
      cancelMove();
      sendPoint(e.clientX, e.clientY);
      this._sendMouseButton(e.button, false);
    };
    const onWheel = (e) => {
      e.preventDefault();
      if (this.session !== session) return;
      cancelMove();
      sendPoint(e.clientX, e.clientY);
      if (e.deltaY !== 0) this._sendWheel(true, e.deltaY > 0 ? -1 : 1);
      if (e.deltaX !== 0) this._sendWheel(false, e.deltaX > 0 ? -1 : 1);
    };
    const onContext = (e) => e.preventDefault();

    canvas.addEventListener('keydown', onKeyDown);
    canvas.addEventListener('keyup', onKeyUp);
    canvas.addEventListener('blur', onBlur);
    host.addEventListener('blur', onBlur);
    canvas.addEventListener('mousemove', onMouseMove);
    canvas.addEventListener('mousedown', onMouseDown);
    host.addEventListener('mouseup', onMouseUp, true);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContext);

    this._disposeInput = () => {
      cancelMove();
      canvas.removeEventListener('keydown', onKeyDown);
      canvas.removeEventListener('keyup', onKeyUp);
      canvas.removeEventListener('blur', onBlur);
      host.removeEventListener('blur', onBlur);
      canvas.removeEventListener('mousemove', onMouseMove);
      canvas.removeEventListener('mousedown', onMouseDown);
      host.removeEventListener('mouseup', onMouseUp, true);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContext);
      this._disposeInput = null;
    };
  },
};
