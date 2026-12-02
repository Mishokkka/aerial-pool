import { BOARD, canPlace, clampCuePlacement, simulateShot } from './physics.js';
import { interpolateShotFrame, createBallRotations, advanceBallRotations } from './animation.js';
import {
  createTable, beginMatch, legalTargetIds, validateShot,
  setCuePosition, resolveShot, reRackPractice
} from './rules.js';
import { PoolAudio } from './audio.js';
import { FELT_THEMES, BALL_COLORS, setupHiDPICanvas, drawScene } from './renderer.js';

const ID = 'aerial-pool';
const CHANNEL = `module.${ID}`;
const MAX_PULL = 180;
const MIN_PULL = 14;
const STRIKE_MS = 95;
const AIM_THROTTLE_MS = 75;
const REMOTE_AIM_TTL_MS = 6000;
const POCKET_TRAIL_MS = 320;
const SPIN_LABELS = Object.freeze({
  center: 'Центр',
  top: 'Накат',
  draw: 'Оттяжка',
  right: 'Прав. винт',
  left: 'Лев. винт'
});

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const esc = value => String(value ?? '').replace(/[&<>"']/g, s => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[s]));

function userColorCss(user, fallback) {
  const raw = typeof user?.color === 'string'
    ? user.color
    : (user?.color?.css ?? user?.color?.toString?.());
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value || fallback;
}

function getSetting(key, fallback) {
  try {
    const value = game?.settings?.get?.(ID, key);
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

function setSetting(key, value) {
  try {
    return game?.settings?.set?.(ID, key, value);
  } catch {
    return undefined;
  }
}

function groupLabel(group) {
  if (group === 'solids') return 'Цельные · 1–7';
  if (group === 'stripes') return 'Полосатые · 9–15';
  return 'Стол открыт';
}

function describeSpin(english, follow) {
  const parts = [];
  if (Math.abs(follow) >= 0.14) parts.push(follow > 0 ? SPIN_LABELS.top : SPIN_LABELS.draw);
  if (Math.abs(english) >= 0.14) parts.push(english > 0 ? SPIN_LABELS.right : SPIN_LABELS.left);
  if (!parts.length) return SPIN_LABELS.center;
  if (parts.length === 2) {
    return `${parts[0]} + ${english > 0 ? 'прав.' : 'лев.'}`;
  }
  return parts[0];
}

let manager;

class PoolManager {
  constructor() {
    this.state = getSetting('worldState', { revision: 0, tables: {} }) ?? { revision: 0, tables: {} };
    this.queue = Promise.resolve();
    this.app = null;
    this.presence = new Map();
    this.pending = new Map();
    this.lastShotRevision = -1;
    this.lastAimSentAt = 0;
  }

  get host() { return game.users?.activeGM ?? null; }
  get isHost() { return Boolean(this.host && this.host.id === game.user?.id); }
  get hostAvailable() { return Boolean(this.host); }

  async init() {
    game.socket?.on?.(CHANNEL, (data, senderId, ...extra) => this.onSocket(data, senderId, ...extra));
    if (!this.isHost) this.requestSync();
    Hooks.on?.('userConnected', (user, connected) => {
      if (connected === false) {
        if (user?.id) {
          for (const set of this.presence.values()) set.delete(user.id);
        }
        if (this.app?.rendered && !this.app.anim) this.app.refresh();
        return;
      }
      if (this.isHost) {
        if (user?.id && user.id !== game.user?.id) {
          this.emit({ type: 'state', hostId: game.user.id, target: user.id, state: this.state });
        } else if (!user?.id) {
          this.emit({ type: 'state', hostId: game.user.id, state: this.state });
        }
      } else {
        this.requestSync();
      }
      if (this.app?.rendered && !this.app.anim) this.app.refresh();
    });
  }

  open(tableId = null) {
    if (!this.app) this.app = new PoolWindow();
    return this.app.go(tableId);
  }

  emit(data) {
    if (game.socket?.connected === false) return false;
    game.socket?.emit?.(CHANNEL, data);
    return true;
  }

  requestSync() {
    if (this.hostAvailable) this.emit({ type: 'syncRequest', userId: game.user.id });
  }

  broadcastAim(tableId, data, { force = false } = {}) {
    if (!tableId || !game.user?.id) return;
    const now = globalThis.performance?.now?.() ?? Date.now();
    if (!force && now - this.lastAimSentAt < AIM_THROTTLE_MS) return;
    this.lastAimSentAt = now;
    this.emit({
      type: 'aim',
      tableId,
      userId: game.user.id,
      angle: Number.isFinite(data?.angle) ? data.angle : 0,
      pull: Number.isFinite(data?.pull) ? data.pull : 0,
      cuePos: data?.cuePos && Number.isFinite(data.cuePos.x) && Number.isFinite(data.cuePos.y)
        ? { x: Math.round(data.cuePos.x * 10) / 10, y: Math.round(data.cuePos.y * 10) / 10 }
        : null
    });
  }

  applyState(state) {
    if (!state || !state.tables || !Number.isInteger(state.revision)) return;
    const currentRevision = this.state?.revision ?? -1;
    if (state.revision < currentRevision) return;
    const activeTableId = this.app?.tableId;
    if (state.revision > currentRevision && this.app?.anim) {
      const prevTable = activeTableId ? this.state?.tables?.[activeTableId] : null;
      const nextTable = activeTableId ? state.tables?.[activeTableId] : null;
      const invalidated = !nextTable
        || (prevTable && (
          nextTable.shotCount !== prevTable.shotCount
          || nextTable.status !== prevTable.status
          || nextTable.shooter !== prevTable.shooter
          || nextTable.updated !== prevTable.updated
          || nextTable.seats?.[0] !== prevTable.seats?.[0]
          || nextTable.seats?.[1] !== prevTable.seats?.[1]
        ));
      if (invalidated) this.app.cancelFrame();
    }
    this.state = state;
    this.app?.refresh();
  }

  async action(action, payload = {}) {
    const request = { type: 'request', userId: game.user.id, action, payload };
    if (this.isHost) return this.enqueue(request);
    if (!this.hostAvailable) throw new Error('Для изменений нужен подключённый ГМ');
    if (game.socket?.connected === false) {
      throw new Error('Нет соединения с сервером Foundry. Проверьте подключение.');
    }
    const requestId = foundry.utils.randomID(16);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.requestSync();
        reject(new Error('Нет ответа от ГМа. Проверьте соединение и перезапустите мир после обновления модуля.'));
      }, 9000);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.emit({ ...request, requestId });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }

  enqueue(request) {
    const run = async () => {
      try {
        await this.process(request);
        if (request.requestId) {
          this.emit({ type: 'result', hostId: game.user.id, target: request.userId, requestId: request.requestId, ok: true });
        }
      } catch (error) {
        console.error(`${ID} | request`, error);
        if (request.requestId) {
          this.emit({
            type: 'result', hostId: game.user.id, target: request.userId,
            requestId: request.requestId, ok: false, message: error.message || 'Действие отклонено'
          });
        } else {
          throw error;
        }
      }
    };
    const task = this.queue.then(run);
    this.queue = task.catch(error => console.error(`${ID} | queue`, error));
    return task;
  }

  onSocket(data, senderId, ...extra) {
    if (!data || typeof data !== 'object' || typeof senderId !== 'string' || !senderId || extra.length) return;
    if (data.type === 'syncRequest') {
      if (this.isHost && game.users?.get?.(senderId)?.active) {
        this.emit({ type: 'state', hostId: game.user.id, target: senderId, state: this.state });
      }
      return;
    }
    if (data.type === 'request') {
      if (this.isHost && game.users?.get?.(senderId)?.active) {
        void this.enqueue({ ...data, userId: senderId });
      }
      return;
    }
    if (data.type === 'opened') {
      if (senderId === this.host?.id && data.target === game.user?.id) this.open(data.tableId);
      return;
    }
    if (data.type === 'presence') {
      const user = game.users?.get?.(senderId);
      if (!user?.active || !this.state.tables[data.tableId]) return;
      for (const set of this.presence.values()) set.delete(senderId);
      if (data.join) {
        if (!this.presence.has(data.tableId)) this.presence.set(data.tableId, new Set());
        this.presence.get(data.tableId).add(senderId);
      }
      if (this.app?.rendered && !this.app.anim) this.app.refresh();
      return;
    }
    if (data.type === 'aim') {
      if (!data.tableId || senderId === game.user?.id) return;
      const table = this.state.tables[data.tableId];
      if (!table || table.status !== 'playing' || table.seats[table.shooter] !== senderId) return;
      this.app?.setRemoteAim?.(data.tableId, data);
      return;
    }
    if (senderId !== this.host?.id || (data.hostId && data.hostId !== senderId)) return;
    if (data.type === 'result' && data.target === game.user.id) {
      const pending = this.pending.get(data.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(data.requestId);
      if (data.ok) pending.resolve();
      else pending.reject(new Error(data.message || 'Действие отклонено'));
      return;
    }
    if (data.type === 'error') {
      if (data.target === game.user.id) {
        if (this.app) this.app.pendingShot = false;
        ui?.notifications?.warn?.(data.message);
        this.app?.refresh();
      }
      return;
    }
    if (data.type === 'state' && (!data.target || data.target === game.user.id)) {
      this.applyState(data.state);
    } else if (
      data.type === 'shot'
      && data.state?.revision >= (this.state?.revision ?? 0)
      && data.state.revision > this.lastShotRevision
    ) {
      this.lastShotRevision = data.state.revision;
      this.state = data.state;
      this.app?.playShot(data);
    }
  }

  announce(tableId, join) {
    if (!game.user?.id) return;
    for (const set of this.presence.values()) set.delete(game.user.id);
    if (join && tableId) {
      if (!this.presence.has(tableId)) this.presence.set(tableId, new Set());
      this.presence.get(tableId).add(game.user.id);
    }
    this.emit({ type: 'presence', tableId, userId: game.user.id, join });
  }

  watchers(tableId) {
    return [...(this.presence.get(tableId) ?? [])]
      .filter(id => game.users?.get?.(id)?.active && !this.state.tables[tableId]?.seats.includes(id))
      .length;
  }

  async commit(state, shot = null) {
    const previous = this.state;
    const prevShotRevision = this.lastShotRevision;
    state.revision = (previous.revision || 0) + 1;

    if (!shot) {
      await game.settings.set(ID, 'worldState', state);
      this.state = state;
      this.emit({ type: 'state', hostId: game.user.id, state });
      this.app?.refresh();
      return;
    }

    // Broadcast animation frames BEFORE persisting terminal positions so
    // Foundry settings onChange never flashes the final layout prematurely.
    this.lastShotRevision = state.revision;
    this.state = state;
    const event = {
      type: 'shot',
      hostId: game.user.id,
      state,
      tableId: shot.tableId,
      frames: shot.frames,
      events: shot.events,
      duration: shot.duration,
      shotAngle: shot.shotAngle,
      shotPull: shot.shotPull,
      english: shot.english,
      follow: shot.follow
    };
    this.emit(event);
    this.app?.playShot(event);

    try {
      await game.settings.set(ID, 'worldState', state);
    } catch (firstError) {
      try {
        await game.settings.set(ID, 'worldState', state);
      } catch (retryError) {
        const recovery = structuredClone(previous);
        recovery.revision = state.revision + 1;
        this.state = recovery;
        this.lastShotRevision = Math.max(prevShotRevision, recovery.revision);
        this.app?.cancelFrame?.();
        this.emit({ type: 'state', hostId: game.user.id, state: recovery });
        this.app?.refresh?.();
        throw retryError ?? firstError;
      }
    }
  }

  async inviteToChat(table) {
    const Chat = globalThis.ChatMessage;
    if (!table || typeof Chat?.create !== 'function') {
      ui?.notifications?.info?.('Пригласите друзей открыть «Бильярдную» через панель слева или Ctrl+Shift+B.');
      return;
    }
    const creator = esc(game.user?.name || 'Игрок');
    const title = esc(table.title || 'Бильярдный стол');
    const content = `
      <div style="padding:8px 10px;border:1px solid #49675d;border-radius:8px;background:#14221f;color:#eef3ed;">
        <div style="font-size:11px;letter-spacing:.08em;color:#e4c078;font-weight:700;">БИЛЬЯРДНАЯ · 8 BALL POOL</div>
        <div style="margin:4px 0;font-size:14px;"><strong>${creator}</strong> приглашает за стол «<strong>${title}</strong>».</div>
        <div style="font-size:12px;color:#b8ccc4;">Откройте бильярд на панели инструментов токенов или клавишами <code>Ctrl+Shift+B</code>.</div>
      </div>`;
    await Chat.create({ content });
  }

  async process({ userId, action, payload = {} }) {
    if (!this.isHost) return;
    const user = game.users?.get?.(userId);
    if (!user?.active) throw new Error('Игрок не подключён');
    const state = structuredClone(this.state);
    const title = String(payload.title ?? '').trim();

    if (action === 'create') {
      if (Object.values(state.tables).some(t => t.seats.includes(userId))) {
        throw new Error('Сначала освободите место за предыдущим столом');
      }
      if (Object.keys(state.tables).length >= 12) {
        throw new Error('Максимум 12 столов. Удалите старые.');
      }
      const mode = payload.mode === 'practice' ? 'practice' : 'match';
      const fallbackTitle = mode === 'practice' ? 'Тренировка' : 'Безымянный стол';
      const id = foundry.utils.randomID(12);
      state.tables[id] = createTable(id, title.slice(0, 50) || fallbackTitle, userId, { mode });
      await this.commit(state);
      this.emit({ type: 'opened', hostId: game.user.id, target: userId, tableId: id });
      if (userId === game.user.id) this.open(id);
      return;
    }

    const table = Object.hasOwn(state.tables, payload.tableId) ? state.tables[payload.tableId] : null;
    if (!table) throw new Error('Стол не найден');
    const seat = table.seats.indexOf(userId);

    if (action === 'seat') {
      if (table.mode === 'practice') throw new Error('В тренировке играет один игрок');
      if (seat !== -1) throw new Error('Вы уже сидите за этим столом');
      if (Object.values(state.tables).some(t => t.seats.includes(userId))) {
        throw new Error('Вы уже заняли место за другим столом');
      }
      const vacancy = table.seats.indexOf(null);
      if (vacancy < 0) throw new Error('Мест нет. Можно наблюдать.');
      if (table.status === 'playing') throw new Error('Партия уже началась');
      table.seats[vacancy] = userId;
      table.lastMessage = `${user.name} занимает место за столом.`;
      table.lastEvent = null;
      table.status = 'waiting';
      table.winner = null;
    } else if (action === 'leave' || action === 'kick') {
      const target = action === 'kick' ? String(payload.target ?? '') : userId;
      if (action === 'kick' && !user.isGM) throw new Error('Удалять игроков может только ГМ');
      const idx = table.seats.indexOf(target);
      if (idx < 0) throw new Error('Игрок не найден за столом');
      table.seats[idx] = null;
      if (table.mode === 'practice' && table.seats.every(s => !s)) {
        delete state.tables[table.id];
      } else {
        table.status = 'waiting';
        table.winner = null;
        table.lastEvent = null;
        table.lastMessage = table.mode === 'practice'
          ? 'Место освобождено.'
          : 'Место освобождено. Для новой партии соберите двух игроков.';
      }
    } else if (action === 'start') {
      if (table.status === 'playing' && !user.isGM && table.mode !== 'practice') {
        throw new Error('Текущую партию может прервать только ГМ');
      }
      if (seat === -1 && !user.isGM) throw new Error('Начать игру может участник или ГМ');
      state.tables[table.id] = beginMatch(table);
    } else if (action === 'rerack') {
      if (seat === -1 && !user.isGM) throw new Error('Переставить пирамиду может участник или ГМ');
      state.tables[table.id] = reRackPractice(table);
    } else if (action === 'remove') {
      if (!user.isGM) throw new Error('Удалять столы может только ГМ');
      delete state.tables[table.id];
    } else if (action === 'place') {
      if (table.seats[table.shooter] !== userId) throw new Error('Сейчас не ваш ход');
      state.tables[table.id] = setCuePosition(table, Number(payload.x), Number(payload.y));
    } else if (action === 'shot') {
      const shot = payload.shot ?? {};
      validateShot(table, userId, shot);
      const physics = simulateShot(table.balls, shot);
      state.tables[table.id] = resolveShot(table, physics);
      await this.commit(state, {
        tableId: table.id,
        frames: physics.frames,
        events: physics.events,
        duration: physics.duration,
        shotAngle: Number(shot.angle),
        shotPull: Number(payload.pull) || 0,
        english: Number(shot.english) || 0,
        follow: Number(shot.follow) || 0
      });
      return;
    } else {
      throw new Error('Неизвестное действие');
    }

    if (state.tables[table.id]) state.tables[table.id].updated = Date.now();
    await this.commit(state);
  }
}

const DIALOG = foundry.applications.api.DialogV2;

async function askTableName() {
  const value = await DIALOG.prompt({
    window: { title: 'Создать бильярдный стол' },
    content: '<div class="form-group"><label for="ap-table-name">Название стола</label><input id="ap-table-name" type="text" name="tableName" value="Бильярдная партия" maxlength="50" autocomplete="off" autofocus required></div>',
    ok: { label: 'Создать стол', callback: (_event, button) => button.form.elements.tableName.value.trim() },
    rejectClose: false,
    modal: true
  });
  return typeof value === 'string' ? value : null;
}

async function confirmPoolAction(title, content) {
  return DIALOG.confirm({
    window: { title },
    content,
    yes: { label: 'Подтвердить' },
    no: { label: 'Отмена' },
    rejectClose: false,
    modal: true
  });
}

const WINDOW = foundry.applications.api.ApplicationV2;

class PoolWindow extends WINDOW {
  static DEFAULT_OPTIONS = {
    id: 'aerial-pool-window',
    classes: ['aerial-pool-window', 'themed', 'theme-dark'],
    window: { title: 'Бильярд · 8 Ball Pool', icon: 'fa-solid fa-pool-8-ball', resizable: true },
    position: { width: 1120, height: 710 }
  };

  constructor(...args) {
    super(...args);
    this.tableId = null;
    this.angle = 0;
    this.power = 50;
    this.pull = 0;
    this.english = 0;
    this.follow = 0;
    this.drag = null;
    this.placingCue = false;
    this.draggingCueBall = false;
    this.cuePreview = null;
    this.placeKey = null;
    this.hover = null;
    this.anim = null;
    this.pendingShot = false;
    this.raf = null;
    this.activePopover = null;
    this.remoteAim = null;
    this.remoteAimTimer = null;
    this.toast = null;
    this.toastTimer = null;
    this.lastToastKey = null;
    this.needsRefresh = false;
    this.rotations = createBallRotations();
    this.canvas = null;
    this._onDocPointerMove = event => this.handleDocPointerMove(event);
    this._onDocPointerUp = event => { void this.handleDocPointerUp(event); };
    this._onDocPointerCancel = () => this.cancelActiveDrag();
    this._onDocKeyDown = event => this.handleKeyDown(event);
    this._onDocClick = event => this.handleOutsideClick(event);
    this._docBound = false;

    this.sounds = Boolean(getSetting('soundEnabled', true));
    this.soundVolume = Number(getSetting('soundVolume', 80));
    this.uiSounds = Boolean(getSetting('uiSoundsEnabled', true));
    this.stereoSound = Boolean(getSetting('stereoSound', true));
    this.feltTheme = String(getSetting('feltTheme', 'emerald'));
    if (!Object.hasOwn(FELT_THEMES, this.feltTheme)) this.feltTheme = 'emerald';
    this.guides = Boolean(getSetting('showGuides', true));
    this.autoResetSpin = Boolean(getSetting('autoResetSpin', true));

    this.audio = new PoolAudio({
      moduleId: ID,
      enabled: this.sounds,
      sfxVolume: clamp(this.soundVolume / 100, 0, 1),
      uiVolume: this.uiSounds ? clamp((this.soundVolume / 100) * 0.85, 0, 1) : 0,
      stereoEnabled: this.stereoSound
    });
    void this.audio.preload();
  }

  syncSettingsFromGame() {
    this.sounds = Boolean(getSetting('soundEnabled', this.sounds));
    this.soundVolume = Number(getSetting('soundVolume', this.soundVolume));
    this.uiSounds = Boolean(getSetting('uiSoundsEnabled', this.uiSounds));
    this.stereoSound = Boolean(getSetting('stereoSound', this.stereoSound));
    const nextTheme = String(getSetting('feltTheme', this.feltTheme));
    if (Object.hasOwn(FELT_THEMES, nextTheme)) this.feltTheme = nextTheme;
    this.guides = Boolean(getSetting('showGuides', this.guides));
    this.autoResetSpin = Boolean(getSetting('autoResetSpin', this.autoResetSpin));
    this.configureAudio();
    this.syncSettingsDOM();
    this.draw();
  }

  syncSettingsDOM() {
    const root = this.element;
    if (!root?.querySelector) return;
    const icon = root.querySelector('[data-sound-icon]');
    if (icon) icon.textContent = this.sounds ? '🔊' : '🔇';
    for (const [sel, val] of [
      ['[data-select="sound"]', this.sounds],
      ['[data-select="uiSounds"]', this.uiSounds],
      ['[data-select="stereo"]', this.stereoSound],
      ['[data-select="guides"]', this.guides],
      ['[data-select="autoResetSpin"]', this.autoResetSpin]
    ]) {
      const box = root.querySelector(sel);
      if (box) box.checked = val;
    }
    const range = root.querySelector('[data-range="soundVolume"]');
    if (range && Number(range.value) !== this.soundVolume) range.value = String(this.soundVolume);
    const out = root.querySelector('[data-value="soundVolume"]');
    if (out) out.textContent = `${this.soundVolume}%`;
    const swatch = root.querySelector('[data-theme-swatch]');
    const theme = FELT_THEMES[this.feltTheme] ?? FELT_THEMES.emerald;
    if (swatch) swatch.style.background = theme.swatch;
    for (const btn of root.querySelectorAll?.('[data-action="set-theme"]') ?? []) {
      btn.classList.toggle('ap-swatch-active', btn.dataset.theme === this.feltTheme);
    }
  }

  configureAudio() {
    const sfx = clamp((Number.isFinite(this.soundVolume) ? this.soundVolume : 80) / 100, 0, 1);
    this.audio.configure({
      enabled: this.sounds,
      sfxVolume: sfx,
      uiVolume: this.uiSounds ? clamp(sfx * 0.85, 0, 1) : 0,
      stereoEnabled: this.stereoSound
    });
  }

  async _renderHTML() {
    const root = document.createElement('div');
    root.className = 'ap-root';
    const table = this.tableId ? manager?.state?.tables?.[this.tableId] : null;
    root.innerHTML = table ? this.tableHTML(table) : this.lobbyHTML();
    return root;
  }

  _replaceHTML(result, content) {
    content.replaceChildren(result);
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const root = this.element?.querySelector?.('.ap-root');
    if (!root) return;

    this.bindDocumentListeners();
    root.addEventListener('pointerdown', () => { void this.audio.unlock(); });
    root.addEventListener('click', event => {
      const button = event.target.closest('[data-action]');
      if (!button || button.disabled) return;
      void this.clickAction(button.dataset.action, button.dataset)
        .catch(error => ui?.notifications?.error?.(error.message || 'Ошибка бильярда'));
    });

    const canvas = root.querySelector('canvas.ap-canvas');
    if (canvas) {
      this.canvas = canvas;
      setupHiDPICanvas(canvas);
      canvas.addEventListener('pointermove', event => this.pointerMove(event));
      canvas.addEventListener('pointerdown', event => this.pointerDown(event));
      canvas.addEventListener('pointerup', event => { void this.pointerUp(event); });
      canvas.addEventListener('pointercancel', () => this.pointerCancel());
      canvas.addEventListener('lostpointercapture', () => {
        if (this.drag?.kind === 'aim' || this.drag?.kind === 'shaft' || this.drag?.kind === 'cueball') {
          this.pointerCancel();
        }
      });
      canvas.addEventListener('contextmenu', event => event.preventDefault());
      canvas.addEventListener('wheel', event => this.onCanvasWheel(event), { passive: false });
      this.draw();
    } else {
      this.canvas = null;
    }

    const powerBar = root.querySelector('[data-power-bar]');
    if (powerBar) {
      powerBar.addEventListener('pointerdown', event => this.powerBarDown(event, powerBar));
      powerBar.addEventListener('contextmenu', event => event.preventDefault());
    }

    const spinPad = root.querySelector('[data-spin-pad]');
    if (spinPad) {
      spinPad.addEventListener('pointerdown', event => this.spinPadDown(event, spinPad));
    }

    const fineWheel = root.querySelector('[data-fine-wheel]');
    if (fineWheel) {
      fineWheel.addEventListener('pointerdown', event => this.fineWheelDown(event, fineWheel));
    }

    root.querySelector('[data-range="soundVolume"]')?.addEventListener('input', event => {
      this.setSoundVolume(Number(event.target.value));
    });
    root.querySelector('[data-select="sound"]')?.addEventListener('change', event => {
      this.setSoundEnabled(Boolean(event.target.checked));
    });
    root.querySelector('[data-select="uiSounds"]')?.addEventListener('change', event => {
      this.setUISoundsEnabled(Boolean(event.target.checked));
    });
    root.querySelector('[data-select="stereo"]')?.addEventListener('change', event => {
      this.setStereoEnabled(Boolean(event.target.checked));
    });
    root.querySelector('[data-select="guides"]')?.addEventListener('change', event => {
      this.setGuidesEnabled(Boolean(event.target.checked));
    });
    root.querySelector('[data-select="autoResetSpin"]')?.addEventListener('change', event => {
      this.autoResetSpin = Boolean(event.target.checked);
      void setSetting('autoResetSpin', this.autoResetSpin);
    });

    this.updatePowerUI();
    this.updateSpinUI();
    this.syncPopoverDOM();
    this.syncToastDOM();
  }

  _onClose(options) {
    this.unbindDocumentListeners();
    this.cancelFrame();
    this.cancelActiveDrag({ redraw: false });
    this.clearRemoteAim();
    if (this.toastTimer) { clearTimeout(this.toastTimer); this.toastTimer = null; }
    if (this.tableId) manager?.announce(this.tableId, false);
    if (manager?.app === this) manager.app = null;
    return super._onClose(options);
  }

  bindDocumentListeners() {
    if (this._docBound) return;
    const doc = globalThis.document;
    if (!doc?.addEventListener) return;
    doc.addEventListener('pointermove', this._onDocPointerMove);
    doc.addEventListener('pointerup', this._onDocPointerUp);
    doc.addEventListener('pointercancel', this._onDocPointerCancel);
    doc.addEventListener('keydown', this._onDocKeyDown);
    doc.addEventListener('click', this._onDocClick);
    this._docBound = true;
  }

  unbindDocumentListeners() {
    if (!this._docBound) return;
    const doc = globalThis.document;
    if (doc?.removeEventListener) {
      doc.removeEventListener('pointermove', this._onDocPointerMove);
      doc.removeEventListener('pointerup', this._onDocPointerUp);
      doc.removeEventListener('pointercancel', this._onDocPointerCancel);
      doc.removeEventListener('keydown', this._onDocKeyDown);
      doc.removeEventListener('click', this._onDocClick);
    }
    this._docBound = false;
  }

  cancelFrame() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = null;
    this.anim = null;
  }

  clearRemoteAim() {
    if (this.remoteAimTimer) {
      clearTimeout(this.remoteAimTimer);
      this.remoteAimTimer = null;
    }
    this.remoteAim = null;
  }

  setRemoteAim(tableId, data) {
    if (tableId !== this.tableId || this.anim) return;
    if (this.remoteAimTimer) clearTimeout(this.remoteAimTimer);
    this.remoteAim = {
      angle: Number.isFinite(data.angle) ? data.angle : 0,
      pull: clamp(Number(data.pull) || 0, 0, MAX_PULL),
      cuePos: data.cuePos ?? null
    };
    this.remoteAimTimer = setTimeout(() => {
      this.remoteAim = null;
      this.remoteAimTimer = null;
      this.draw();
    }, REMOTE_AIM_TTL_MS);
    this.draw();
  }

  showToast(title, detail = '', kind = 'info') {
    if (!title) return;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toast = { title, detail, kind };
    this.syncToastDOM();
    this.toastTimer = setTimeout(() => {
      this.toast = null;
      this.toastTimer = null;
      this.syncToastDOM();
    }, 2800);
  }

  syncToastDOM() {
    const el = this.element?.querySelector?.('[data-toast]');
    if (!el) return;
    if (!this.toast) {
      el.hidden = true;
      el.className = 'ap-toast';
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    el.className = `ap-toast ap-toast-${esc(this.toast.kind)}`;
    el.innerHTML = `<strong>${esc(this.toast.title)}</strong>${this.toast.detail ? ` <span>${esc(this.toast.detail)}</span>` : ''}`;
  }

  togglePopover(name) {
    this.activePopover = this.activePopover === name ? null : name;
    this.syncPopoverDOM();
  }

  syncPopoverDOM() {
    const root = this.element?.querySelector?.('.ap-root');
    if (!root) return;
    for (const panel of root.querySelectorAll?.('[data-popover]') ?? []) {
      panel.hidden = panel.dataset.popover !== this.activePopover;
    }
    for (const btn of root.querySelectorAll?.('[data-popover-btn]') ?? []) {
      btn.classList.toggle('ap-tool-active', btn.dataset.popoverBtn === this.activePopover);
    }
  }

  handleOutsideClick(event) {
    if (!this.activePopover || !this.element) return;
    const insidePopover = event.target?.closest?.('[data-popover]');
    const onTrigger = event.target?.closest?.('[data-popover-btn]');
    if (!insidePopover && !onTrigger) {
      this.activePopover = null;
      this.syncPopoverDOM();
    }
  }

  handleKeyDown(event) {
    if (!this.rendered || !this.tableId) return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (event.key === 'Escape') {
      if (this.drag?.kind === 'power' || this.drag?.kind === 'shaft') {
        this.cancelActiveDrag();
        return;
      }
      if (this.activePopover) {
        this.activePopover = null;
        this.syncPopoverDOM();
      }
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const table = manager?.state?.tables?.[this.tableId];
    if (!this.canControl(table) || this.placingCue || this.draggingCueBall) return;
    event.preventDefault?.();
    const step = event.shiftKey ? 0.0015 : 0.006;
    this.nudgeAngle(event.key === 'ArrowLeft' ? -step : step);
  }

  nudgeAngle(delta) {
    const table = manager?.state?.tables?.[this.tableId];
    if (!this.canControl(table) || this.placingCue || this.draggingCueBall) return;
    this.angle += delta;
    this.draw();
    manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: this.pull });
  }

  go(tableId) {
    if (tableId === this.tableId) return this.render({ force: true });
    this.cancelFrame();
    this.cancelActiveDrag({ redraw: false });
    this.clearRemoteAim();
    this.activePopover = null;
    if (this.tableId) manager?.announce(this.tableId, false);
    this.tableId = tableId;
    this.placeKey = null;
    this.rotations = createBallRotations();
    const table = manager?.state?.tables?.[tableId];
    if (table?.ballInHand && table.mode !== 'practice' && this.currentPlayer(table)) {
      this.placeKey = `${table.id}/${table.shotCount}/${table.shooter}`;
      this.placingCue = true;
    } else {
      this.placingCue = false;
    }
    if (tableId) manager?.announce(tableId, true);
    return this.render({ force: true });
  }

  refresh() {
    if (!this.rendered) return;
    if ((this.anim || this.drag) && manager?.state?.tables?.[this.tableId]) {
      if (this.drag) this.needsRefresh = true;
      return;
    }
    this.needsRefresh = false;
    if (this.tableId && !manager?.state?.tables?.[this.tableId]) {
      manager?.announce(this.tableId, false);
      this.tableId = null;
      this.placeKey = null;
      this.cancelActiveDrag({ redraw: false });
      this.clearRemoteAim();
    }
    const table = manager?.state?.tables?.[this.tableId];
    if (table?.shotCount === 0) this.rotations = createBallRotations();
    const key = table?.ballInHand && table.mode !== 'practice' && this.currentPlayer(table)
      ? `${table.id}/${table.shotCount}/${table.shooter}`
      : null;
    if (key !== this.placeKey) {
      this.placeKey = key;
      this.placingCue = Boolean(key);
    }
    void this.render({ force: true });
  }

  playSound(event) {
    this.audio.playPhysicsEvent(event);
  }

  playShot({ tableId, frames, events = [], duration, shotAngle = this.angle, shotPull = 0, english = 0, follow = 0 }) {
    if (tableId !== this.tableId || !this.rendered || !frames?.length || typeof requestAnimationFrame !== 'function') {
      this.refresh();
      return;
    }
    this.cancelFrame();
    this.cancelActiveDrag({ redraw: false });
    this.clearRemoteAim();
    if (!this.rotations) this.rotations = createBallRotations();
    this.pendingShot = false;
    this.audio.resetShotDebounce();

    const pull = Math.max(0, Number(shotPull) || 0);
    const leadIn = pull > 0 ? STRIKE_MS : 0;
    const initialCue = frames[0]?.b?.find(([id]) => id === 0);
    const strikeOrigin = initialCue ? { x: initialCue[1], y: initialCue[2] } : null;
    let prevBalls = (frames[0]?.b ?? []).map(([id, x, y]) => ({ id, x, y, pocketed: false }));
    let prevElapsed = 0;

    this.anim = {
      frames, events, duration, leadIn, pull, shotAngle,
      start: performance.now(), eventIndex: 0
    };

    const tick = now => {
      if (!this.anim || !this.canvas || !this.rendered) {
        this.cancelFrame();
        return;
      }
      try {
        const animation = this.anim;
        const rawElapsed = Math.max(0, now - animation.start);
        if (rawElapsed < animation.leadIn) {
          const progress = rawElapsed / animation.leadIn;
          const eased = progress * progress;
          const strikeOffset = eased * (animation.pull * 0.67 + 7);
          const idleBalls = (animation.frames[0]?.b ?? []).map(([id, x, y]) => ({ id, x, y, pocketed: false }));
          this.draw(idleBalls, [], {
            cue: strikeOrigin, angle: animation.shotAngle, pull: animation.pull, strikeOffset
          });
          this.raf = requestAnimationFrame(tick);
          return;
        }

        const elapsed = rawElapsed - animation.leadIn;
        const dtFrames = Math.max(0, (elapsed - prevElapsed) / 16.67);
        prevElapsed = elapsed;
        const scene = interpolateShotFrame(animation.frames, animation.events, elapsed);
        const spinWeight = elapsed < 280 ? (1 - elapsed / 280) : 0;
        const cueSpin = spinWeight > 0 ? -(Number(english) || 0) * 0.09 * spinWeight * dtFrames : 0;
        const followAmount = Number(follow) || 0;
        const slideDist = spinWeight > 0 && Math.abs(followAmount) > 0.02
          ? followAmount * spinWeight * BOARD.radius * 0.35 * dtFrames
          : 0;
        const cueSlide = slideDist !== 0
          ? { x: Math.cos(animation.shotAngle) * slideDist, y: Math.sin(animation.shotAngle) * slideDist }
          : null;
        advanceBallRotations(this.rotations, prevBalls, scene.balls, BOARD.radius, cueSpin, cueSlide);
        prevBalls = scene.balls;

        const strikeCue = elapsed < 45 && animation.leadIn > 0
          ? {
            cue: strikeOrigin, angle: animation.shotAngle, pull: animation.pull,
            strikeOffset: animation.pull * 0.67 + 10
          }
          : null;
        this.draw(scene.balls, scene.pockets, strikeCue);

        while (animation.eventIndex < animation.events.length && animation.events[animation.eventIndex].t <= elapsed) {
          this.playSound(animation.events[animation.eventIndex++]);
        }

        if (elapsed >= animation.duration + POCKET_TRAIL_MS) {
          this.cancelFrame();
          this.onShotFinished();
          this.refresh();
        } else {
          this.raf = requestAnimationFrame(tick);
        }
      } catch (error) {
        // Canvas or audio errors must never lock the table in animating state.
        console.error(`${ID} | shot playback failed`, error);
        this.cancelFrame();
        ui?.notifications?.error?.('Ошибка анимации удара. Показано итоговое положение шаров.');
        this.refresh();
      }
    };
    this.raf = requestAnimationFrame(tick);
  }

  onShotFinished() {
    if (this.autoResetSpin && (this.english !== 0 || this.follow !== 0)) {
      this.english = 0;
      this.follow = 0;
    }
    const table = manager?.state?.tables?.[this.tableId];
    if (!table) return;
    const me = this.currentPlayer(table);
    const ev = table.lastEvent;
    if (table.status === 'finished') {
      if (table.mode === 'practice') {
        this.audio.playUI('win');
        this.showToast(ev?.title || 'Стол очищен!', ev?.detail || '', 'win');
      } else {
        const mySeat = table.seats.indexOf(game.user?.id);
        const won = mySeat === -1 || table.winner === mySeat;
        this.audio.playUI(won ? 'win' : 'loss');
        this.showToast(ev?.title || 'Партия завершена', ev?.detail || '', won ? 'win' : 'foul');
      }
      return;
    }
    if (ev?.kind === 'foul') {
      this.audio.playUI('foul');
      this.showToast(ev.title, ev.detail, 'foul');
    } else if (ev?.kind === 'groups') {
      if (me) this.audio.playUI('turn');
      this.showToast(ev.title, ev.detail, 'groups');
    } else if (me) {
      this.audio.playUI('turn');
      if (ev?.kind === 'miss' && table.mode === 'match') {
        this.showToast('Ваш ход', ev.detail || 'Прицельтесь и выполните удар.', 'turn');
      }
    }
  }

  name(userId) {
    return esc(game.users?.get?.(userId)?.name || (userId ? 'Отключённый игрок' : 'Свободное место'));
  }

  userBadgeHTML(userId, seatIdx) {
    const user = game.users?.get?.(userId);
    const label = user?.name ? esc(user.name.trim()[0]?.toUpperCase() || '?') : `0${seatIdx + 1}`;
    if (user?.avatar) {
      return `<div class="ap-avatar"><img src="${esc(user.avatar)}" alt="${label}"></div>`;
    }
    const color = esc(userColorCss(user, seatIdx === 0 ? '#50b494' : '#d9b066'));
    return `<div class="ap-avatar" style="--avatar-bg:${color}"><span>${label}</span></div>`;
  }

  currentPlayer(table) {
    return Boolean(table && table.seats[table.shooter] === game.user?.id && table.status === 'playing');
  }

  canControl(table) {
    return Boolean(table && this.currentPlayer(table) && !this.anim && !this.pendingShot && manager?.hostAvailable);
  }

  setSoundEnabled(enabled) {
    this.sounds = Boolean(enabled);
    this.configureAudio();
    void setSetting('soundEnabled', this.sounds);
    const icon = this.element?.querySelector?.('[data-sound-icon]');
    if (icon) icon.textContent = this.sounds ? '🔊' : '🔇';
  }

  setSoundVolume(value) {
    this.soundVolume = clamp(Math.round(Number(value) || 0), 0, 100);
    this.configureAudio();
    void setSetting('soundVolume', this.soundVolume);
    const out = this.element?.querySelector?.('[data-value="soundVolume"]');
    if (out) out.textContent = `${this.soundVolume}%`;
  }

  setUISoundsEnabled(enabled) {
    this.uiSounds = Boolean(enabled);
    this.configureAudio();
    void setSetting('uiSoundsEnabled', this.uiSounds);
  }

  setStereoEnabled(enabled) {
    this.stereoSound = Boolean(enabled);
    this.configureAudio();
    void setSetting('stereoSound', this.stereoSound);
  }

  setGuidesEnabled(enabled) {
    this.guides = Boolean(enabled);
    void setSetting('showGuides', this.guides);
    this.draw();
  }

  setFeltTheme(themeId) {
    if (!Object.hasOwn(FELT_THEMES, themeId)) return;
    this.feltTheme = themeId;
    void setSetting('feltTheme', themeId);
    const swatch = this.element?.querySelector?.('[data-theme-swatch]');
    if (swatch) swatch.style.background = FELT_THEMES[themeId].swatch;
    for (const btn of this.element?.querySelectorAll?.('[data-action="set-theme"]') ?? []) {
      btn.classList.toggle('ap-swatch-active', btn.dataset.theme === themeId);
    }
    this.draw();
  }

  lobbyHTML() {
    const tables = Object.values(manager?.state?.tables ?? {}).sort((a, b) => b.updated - a.updated);
    return `<div class="ap-lobby">
      <div class="ap-masthead">
        <div>
          <span class="ap-eyebrow">ВОЗДУШНЫЕ ОСТРОВА · 8 BALL POOL</span>
          <h1>Бильярдная</h1>
          <p>Американская восьмёрка для компании: кручёные удары, точный прицел, живая трансляция и одиночная тренировка.</p>
        </div>
        <div class="ap-lobby-actions">
          <button class="ap-primary" data-action="create" ${!manager?.hostAvailable ? 'disabled' : ''}>＋ Стол 1 на 1</button>
          <button class="ap-secondary" data-action="create-practice" ${!manager?.hostAvailable ? 'disabled' : ''}>◎ Тренировка</button>
        </div>
      </div>
      <div class="ap-lobby-toolbar">
        <div><strong>Активные столы</strong><small>${tables.length} / 12 · ${manager?.hostAvailable ? 'ГМ в сети: можно играть' : 'Нет подключённого ГМа: только просмотр'}</small></div>
      </div>
      <div class="ap-lobby-list">${tables.length ? tables.map(t => {
        const isPractice = t.mode === 'practice';
        const occupied = t.seats.filter(Boolean).length;
        const maxSeats = isPractice ? 1 : 2;
        const state = t.status === 'playing' ? 'Идёт партия' : t.status === 'finished' ? 'Завершена' : 'Ожидание игроков';
        const scoreTag = !isPractice && ((t.scores?.[0] ?? 0) > 0 || (t.scores?.[1] ?? 0) > 0)
          ? `<span class="ap-score-chip">${t.scores[0]} : ${t.scores[1]}</span>` : '';
        const playersText = isPractice
          ? `${this.name(t.seats[0])} <span>· одиночная разминка</span>`
          : `${this.name(t.seats[0])} <span>против</span> ${this.name(t.seats[1])}`;
        return `<div class="ap-room">
          <div class="ap-room-icon ${isPractice ? 'ap-room-practice' : ''}">${isPractice ? '◎' : '8'}</div>
          <div class="ap-room-desc">
            <div class="ap-room-title-row">
              <h3>${esc(t.title)}</h3>
              <span class="ap-mode-pill">${isPractice ? 'Тренировка' : '1 на 1'}</span>
              ${scoreTag}
            </div>
            <p>${playersText}</p>
            <small>${esc(state)} · ${occupied}/${maxSeats} игроков · Зрителей: ${manager.watchers(t.id)}</small>
          </div>
          <button class="ap-open-btn" data-action="watch" data-table="${esc(t.id)}">Открыть стол</button>
        </div>`;
      }).join('') : '<div class="ap-empty">Пока нет ни одного стола. Создайте матч 1 на 1 или откройте тренировку, чтобы размяться.</div>'}</div>
      <div class="ap-footnote">Foundry VTT v13 · Состояние сохраняется в мире · Горячая клавиша: Ctrl+Shift+B</div>
    </div>`;
  }

  targetRackHTML(table, idx) {
    const group = table.groups?.[idx];
    if (group === 'solids' || group === 'stripes') {
      const start = group === 'solids' ? 1 : 9;
      const ids = Array.from({ length: 7 }, (_, i) => start + i);
      const allCleared = ids.every(id => table.balls.find(b => b.id === id)?.pocketed);
      if (allCleared) {
        const eightOut = table.balls.find(b => b.id === 8)?.pocketed;
        return `<div class="ap-target-rack">
          <span class="ap-rack-tag ap-rack-eight">ЦЕЛЬ: ВОСЬМЁРКА</span>
          <span class="ap-mini-ball ap-mini-eight ${eightOut ? 'ap-potted' : 'ap-glow'}" style="--ball:${BALL_COLORS[8]}">8</span>
        </div>`;
      }
      return `<div class="ap-target-rack">${ids.map(id => {
        const potted = table.balls.find(b => b.id === id)?.pocketed;
        return `<span class="ap-mini-ball ${potted ? 'ap-potted' : ''} ${id > 8 ? 'ap-striped' : ''}" style="--ball:${BALL_COLORS[id]}" title="Шар ${id}">${id}</span>`;
      }).join('')}</div>`;
    }
    return `<div class="ap-target-rack ap-rack-open">${Array.from({ length: 7 }, () => '<span class="ap-mini-slot"></span>').join('')}</div>`;
  }

  hudHTML(table) {
    const active = table.status === 'playing';
    const practice = table.mode === 'practice';
    if (practice) {
      const pottedCount = table.balls.filter(b => b.id > 0 && b.pocketed).length;
      const ballsStrip = Array.from({ length: 15 }, (_, idx) => {
        const id = idx + 1;
        const potted = table.balls.find(b => b.id === id)?.pocketed;
        return `<span class="ap-mini-ball ap-mini-xs ${potted ? 'ap-potted' : ''} ${id > 8 ? 'ap-striped' : ''} ${id === 8 ? 'ap-mini-eight' : ''}" style="--ball:${BALL_COLORS[id]}" title="Шар ${id}">${id}</span>`;
      }).join('');
      return `<div class="ap-hud ap-hud-practice">
        <div class="ap-player ap-player-active ap-player-solo">
          ${this.userBadgeHTML(table.seats[0], 0)}
          <div class="ap-player-data">
            <strong>${this.name(table.seats[0])} <span class="ap-turn-chip">ТРЕНИРОВКА</span></strong>
            <small>Забито шаров: ${pottedCount} / 15 · Ударов: ${table.shotCount}</small>
          </div>
        </div>
        <div class="ap-practice-strip">${ballsStrip}</div>
      </div>`;
    }

    const cards = table.seats.map((id, idx) => {
      const isTurn = active && table.shooter === idx;
      const isMe = id && id === game.user?.id;
      const wins = table.scores?.[idx] ?? 0;
      const winBadge = table.status === 'finished' && table.winner === idx
        ? '<span class="ap-winner-badge">ПОБЕДА</span>'
        : isTurn ? `<span class="ap-turn-chip">${isMe ? 'ВАШ ХОД' : 'ХОДИТ'}</span>` : '';
      return `<div class="ap-player ${isTurn ? 'ap-player-active' : ''} ${idx === 1 ? 'ap-player-right' : ''}">
        ${this.userBadgeHTML(id, idx)}
        <div class="ap-player-data">
          <div class="ap-player-name-row">
            <strong>${this.name(id)}</strong>
            ${winBadge}
            ${game.user?.isGM && id ? `<button class="ap-kick-btn" data-action="kick" data-target="${esc(id)}" title="Освободить место">×</button>` : ''}
          </div>
          <div class="ap-player-meta">
            <small>${groupLabel(table.groups?.[idx])}</small>
            <span class="ap-wins-badge" title="Побед за этим столом">★ ${wins}</span>
          </div>
          ${this.targetRackHTML(table, idx)}
        </div>
      </div>`;
    });

    const centerBadge = `<div class="ap-hud-center">
      <div class="ap-vs">VS</div>
      <div class="ap-shot-count">${table.shotCount} уд.</div>
    </div>`;
    return `<div class="ap-hud">${cards[0]}${centerBadge}${cards[1]}</div>`;
  }

  tableHTML(table) {
    const me = this.currentPlayer(table);
    const active = table.status === 'playing';
    const practice = table.mode === 'practice';
    const canAct = this.canControl(table);
    const seat = table.seats.indexOf(game.user?.id);
    const vacant = !practice && table.seats.includes(null) && !active;
    const theme = FELT_THEMES[this.feltTheme] ?? FELT_THEMES.emerald;
    const hostReady = Boolean(manager?.hostAvailable);

    const matchButtons = [
      !practice && seat < 0 && vacant
        ? `<button data-action="seat" class="ap-primary" ${!hostReady ? 'disabled' : ''}>Занять место</button>` : '',
      !practice && (seat >= 0 || game.user?.isGM) && table.seats.every(Boolean) && (!active || game.user?.isGM)
        ? `<button data-action="start" class="ap-primary" ${!hostReady ? 'disabled' : ''}>${table.status === 'waiting' ? 'Начать партию' : 'Новая партия'}</button>` : '',
      practice && (seat >= 0 || game.user?.isGM)
        ? `<button data-action="rerack" class="ap-primary" ${!hostReady ? 'disabled' : ''}>Новая пирамида</button>` : '',
      seat >= 0
        ? `<button data-action="leave" class="ap-quiet" ${!hostReady ? 'disabled' : ''}>Покинуть</button>` : '',
      game.user?.isGM
        ? `<button data-action="remove" class="ap-danger" ${!hostReady ? 'disabled' : ''}>Удалить</button>` : ''
    ].join('');

    const themeButtons = Object.entries(FELT_THEMES).map(([id, item]) => `
      <button type="button" class="ap-swatch-btn ${id === this.feltTheme ? 'ap-swatch-active' : ''}" data-action="set-theme" data-theme="${esc(id)}">
        <span class="ap-swatch-dot" style="background:${item.swatch}"></span>
        <span>${esc(item.label)}</span>
      </button>`).join('');

    const historyItems = table.history?.length
      ? table.history.slice(0, 12).map(s => `<p>${esc(s)}</p>`).join('')
      : '<p class="ap-empty-hist">Ударов ещё не было.</p>';

    const victoryOverlay = table.status === 'finished' ? `
      <div class="ap-victory-overlay">
        <div class="ap-victory-card">
          <span class="ap-eyebrow">${practice ? 'ТРЕНИРОВКА ЗАВЕРШЕНА' : 'ПАРТИЯ ЗАВЕРШЕНА'}</span>
          <h3>${practice ? 'Все шары забиты!' : `Победил: ${this.name(table.seats[table.winner])}`}</h3>
          ${!practice ? `<p class="ap-victory-score">Счёт за столом: <b>${table.scores?.[0] ?? 0} : ${table.scores?.[1] ?? 0}</b></p>` : ''}
          <p class="ap-victory-msg">${esc(table.lastMessage)}</p>
          <div class="ap-victory-btns">
            ${(seat >= 0 || game.user?.isGM)
              ? `<button class="ap-primary" data-action="${practice ? 'rerack' : 'start'}" ${!hostReady ? 'disabled' : ''}>${practice ? 'Новая пирамида' : 'Реванш'}</button>`
              : ''}
            ${practice && seat >= 0
              ? `<button class="ap-quiet" data-action="leave" ${!hostReady ? 'disabled' : ''}>Покинуть</button>`
              : ''}
            <button class="ap-quiet" data-action="back">К списку столов</button>
          </div>
        </div>
      </div>` : '';

    const bottomHint = !active
      ? (practice ? 'Нажмите «Новая пирамида» для разминки.' : 'Соберите двух игроков и нажмите «Начать партию».')
      : !me
        ? `Наблюдение за ходом: ${this.name(table.seats[table.shooter])}`
        : this.placingCue
          ? (table.placement === 'head'
            ? 'Кликните по свободной зоне слева (до линии дома), чтобы поставить биток.'
            : 'Кликните на стол для установки битка. Перетаскивайте биток в любой момент.')
          : 'Тяните по столу для прицела (отпустите — зафиксируется). Колесо/стрелки — точная доводка. Сила удара — слева или тягой за кий.';

    const canReposition = Boolean(canAct && (table.ballInHand || practice));
    const pullRatio = Math.round((this.pull / MAX_PULL) * 100);
    const spinDotLeft = 50 + this.english * 38;
    const spinDotTop = 50 - this.follow * 38;

    return `<div class="ap-game">
      <header class="ap-topbar">
        <div class="ap-top-left">
          <button data-action="back" class="ap-quiet ap-back-btn">← Лобби</button>
          <div class="ap-title-block">
            <h2>${esc(table.title)}</h2>
            <span class="ap-mode-pill">${practice ? 'Тренировка' : '8 Ball Pool'}</span>
            <span class="ap-spectator-pill" title="Зрители">👁 ${manager.watchers(table.id)}</span>
          </div>
        </div>
        <div class="ap-top-tools">
          <label class="ap-guide-pill" title="Показывать линию прицеливания">
            <input type="checkbox" data-select="guides" ${this.guides ? 'checked' : ''}> Прицел
          </label>
          <button type="button" class="ap-tool-btn" data-action="toggle-popover" data-popover-btn="sound" title="Настройки звука">
            <span data-sound-icon>${this.sounds ? '🔊' : '🔇'}</span> Звук
          </button>
          <button type="button" class="ap-tool-btn" data-action="toggle-popover" data-popover-btn="theme" title="Цвет сукна">
            <span class="ap-swatch-dot" data-theme-swatch style="background:${theme.swatch}"></span> Сукно
          </button>
          <button type="button" class="ap-tool-btn" data-action="toggle-popover" data-popover-btn="history" title="Журнал ударов">Журнал</button>
          <button type="button" class="ap-tool-btn" data-action="toggle-popover" data-popover-btn="rules" title="Правила и управление">?</button>
          ${!practice ? `<button type="button" class="ap-tool-btn" data-action="invite" title="Отправить приглашение в чат">В чат</button>` : ''}
          ${matchButtons}
        </div>

        <div class="ap-popover ap-popover-sound" data-popover="sound" hidden>
          <div class="ap-pop-title">Настройки звука</div>
          <label class="ap-check-row"><input type="checkbox" data-select="sound" ${this.sounds ? 'checked' : ''}> Включить все звуки</label>
          <label class="ap-vol-row">
            <span>Громкость эффектов <b data-value="soundVolume">${this.soundVolume}%</b></span>
            <input type="range" min="0" max="100" step="5" value="${this.soundVolume}" data-range="soundVolume">
          </label>
          <label class="ap-check-row"><input type="checkbox" data-select="uiSounds" ${this.uiSounds ? 'checked' : ''}> Сигналы хода, фола и победы</label>
          <label class="ap-check-row"><input type="checkbox" data-select="stereo" ${this.stereoSound ? 'checked' : ''}> Объёмное стерео по ширине стола</label>
          <div class="ap-pop-footer">
            <button type="button" class="ap-primary ap-btn-sm" data-action="test-sound">Тест звука</button>
          </div>
        </div>

        <div class="ap-popover ap-popover-theme" data-popover="theme" hidden>
          <div class="ap-pop-title">Цвет сукна</div>
          <div class="ap-theme-swatches">${themeButtons}</div>
        </div>

        <div class="ap-popover ap-popover-history" data-popover="history" hidden>
          <div class="ap-pop-title">Журнал партии (${table.shotCount} уд.)</div>
          <div class="ap-history-list">${historyItems}</div>
        </div>

        <div class="ap-popover ap-popover-rules" data-popover="rules" hidden>
          <div class="ap-pop-title">Управление и правила</div>
          <ul class="ap-rules-list">
            <li><b>Прицел:</b> зажмите и ведите по сукну (Shift — точнее). Отпустив кнопку, угол фиксируется.</li>
            <li><b>Точная доводка:</b> колесо правее стола, прокрутка мыши или стрелки ←/→.</li>
            <li><b>Удар:</b> потяните ползунок слева вниз и отпустите — или тяните прямо за кий назад.</li>
            <li><b>Винт и накат:</b> переместите красную точку на битке справа.</li>
            <li><b>Биток с руки:</b> перетаскивайте биток по столу при фоле или в тренировке.</li>
            <li><b>Восьмёрка:</b> цельные (1–7) против полосатых (9–15), без заказа лузы.</li>
          </ul>
        </div>
      </header>

      ${this.hudHTML(table)}

      <div class="ap-arena">
        <aside class="ap-power-dock ${!canAct || this.placingCue ? 'ap-disabled-dock' : ''}">
          <div class="ap-dock-title">УДАР</div>
          <div class="ap-power-bar" data-power-bar title="Потяните вниз для замаха и отпустите для удара">
            <div class="ap-power-cancel-zone"><span>✕</span></div>
            <div class="ap-power-track">
              <div class="ap-power-fill" data-power-fill style="height:${pullRatio}%"></div>
              <div class="ap-power-handle" data-power-handle style="top:${pullRatio}%"></div>
            </div>
          </div>
          <b class="ap-power-readout" data-power-text>${this.drag ? (this.pull >= MIN_PULL ? `${this.power}%` : 'Отмена') : 'Тяни'}</b>
        </aside>

        <div class="ap-stage">
          <div class="ap-toast" data-toast hidden></div>
          <div class="ap-table-frame">
            <canvas class="ap-canvas" width="${BOARD.width}" height="${BOARD.height}" aria-label="Бильярдный стол 8 Ball Pool"></canvas>
          </div>
          ${victoryOverlay}
        </div>

        <aside class="ap-control-dock ${!canAct ? 'ap-disabled-dock' : ''}">
          <div class="ap-spin-card">
            <div class="ap-dock-title">ПОДКРУТКА</div>
            <div class="ap-spin-pad" data-spin-pad title="Перетащите точку удара по битку">
              <div class="ap-spin-safe"></div>
              <div class="ap-spin-cross-h"></div>
              <div class="ap-spin-cross-v"></div>
              <div class="ap-spin-dot" data-spin-dot style="left:${spinDotLeft}%;top:${spinDotTop}%"></div>
            </div>
            <div class="ap-spin-label" data-spin-label>${esc(describeSpin(this.english, this.follow))}</div>
            <div class="ap-spin-actions">
              <button type="button" class="ap-quiet ap-btn-xs" data-action="reset-spin" ${!canAct ? 'disabled' : ''}>Сброс</button>
              <label class="ap-auto-spin" title="Сбрасывать подкрутку после каждого удара">
                <input type="checkbox" data-select="autoResetSpin" ${this.autoResetSpin ? 'checked' : ''}> Авто
              </label>
            </div>
          </div>

          <div class="ap-fine-card">
            <div class="ap-dock-title">ТОЧНО</div>
            <div class="ap-fine-wheel" data-fine-wheel title="Проведите вверх или вниз для микроподстройки прицела">
              <div class="ap-wheel-ribs"></div>
            </div>
            <div class="ap-nudge-row">
              <button type="button" class="ap-quiet ap-btn-xs" data-action="nudge-left" ${!canAct ? 'disabled' : ''} title="Левее">◀</button>
              <button type="button" class="ap-quiet ap-btn-xs" data-action="nudge-right" ${!canAct ? 'disabled' : ''} title="Правее">▶</button>
            </div>
          </div>
        </aside>
      </div>

      <footer class="ap-statusbar">
        <span class="ap-status-dot ${me && active ? 'ap-dot-live' : ''}"></span>
        <span class="ap-status-msg">${esc(table.lastMessage)}</span>
        <span class="ap-status-hint">${esc(bottomHint)}</span>
        ${canReposition && !practice ? `<button type="button" class="ap-quiet ap-btn-xs" data-action="reposition">Переставить биток</button>` : ''}
      </footer>
    </div>`;
  }

  async clickAction(action, data = {}) {
    if (action === 'back') return this.go(null);
    if (action === 'watch') return this.go(data.table);
    if (action === 'create') {
      const title = await askTableName();
      if (title === null) return;
      return manager.action('create', { title, mode: 'match' });
    }
    if (action === 'create-practice') {
      return manager.action('create', { title: 'Тренировка', mode: 'practice' });
    }
    if (action === 'toggle-popover') {
      this.togglePopover(data.popoverBtn);
      return;
    }
    if (action === 'set-theme') {
      this.setFeltTheme(data.theme);
      this.activePopover = null;
      this.syncPopoverDOM();
      return;
    }
    if (action === 'test-sound') {
      void this.audio.unlock().then(() => this.audio.playUI('test'));
      return;
    }
    if (action === 'reset-spin') {
      this.english = 0;
      this.follow = 0;
      this.updateSpinUI();
      this.audio.playUI('chalk');
      this.draw();
      return;
    }
    if (action === 'nudge-left') {
      this.nudgeAngle(-0.006);
      return;
    }
    if (action === 'nudge-right') {
      this.nudgeAngle(0.006);
      return;
    }
    if (!this.tableId) return;
    const request = { tableId: this.tableId };
    if (action === 'seat' || action === 'leave' || action === 'start' || action === 'rerack') {
      return manager.action(action, request);
    }
    if (action === 'invite') {
      const table = manager?.state?.tables?.[this.tableId];
      return manager.inviteToChat(table);
    }
    if (action === 'kick') {
      const playerName = esc(game.users?.get?.(data.target)?.name ?? '');
      if (await confirmPoolAction('Освободить место', `Освободить место игрока <strong>${playerName}</strong>?`)) {
        return manager.action('kick', { ...request, target: data.target });
      }
      return;
    }
    if (action === 'remove') {
      if (await confirmPoolAction('Удалить бильярдный стол', 'Удалить стол и сохранённую партию? Это действие нельзя отменить.')) {
        return manager.action('remove', request);
      }
      return;
    }
    if (action === 'reposition') {
      const table = manager?.state?.tables?.[this.tableId];
      if (table && (table.ballInHand || table.mode === 'practice') && this.currentPlayer(table) && !this.pendingShot) {
        this.placingCue = true;
        this.cancelActiveDrag();
        this.refresh();
      }
    }
  }

  toBoard(event) {
    const box = this.canvas.getBoundingClientRect();
    const w = box.width || BOARD.width;
    const h = box.height || BOARD.height;
    return {
      x: (event.clientX - box.left) * BOARD.width / w,
      y: (event.clientY - box.top) * BOARD.height / h
    };
  }

  onCanvasWheel(event) {
    const table = manager?.state?.tables?.[this.tableId];
    if (!this.canControl(table) || this.placingCue || this.draggingCueBall) return;
    event.preventDefault?.();
    const dir = Math.sign(event.deltaY || 0);
    if (!dir) return;
    this.nudgeAngle(dir * (event.shiftKey ? 0.0014 : 0.0045));
  }

  pointerDown(event) {
    void this.audio.unlock();
    if (event.button === 2) {
      if (this.drag) this.cancelActiveDrag();
      return;
    }
    if (event.button !== 0) return;
    const table = manager?.state?.tables?.[this.tableId];
    if (!this.canControl(table)) return;
    event.preventDefault?.();
    const pos = this.toBoard(event);
    this.hover = pos;
    const cue = table.balls.find(b => b.id === 0);
    const headOnly = table.placement === 'head';
    const allowBallMove = Boolean(table.ballInHand || table.mode === 'practice');

    if (allowBallMove && cue && !cue.pocketed && Math.hypot(pos.x - cue.x, pos.y - cue.y) <= BOARD.radius + 10) {
      this.placingCue = false;
      this.draggingCueBall = true;
      const clamped = clampCuePlacement(table.balls, pos.x, pos.y, { headOnly });
      this.cuePreview = clamped ? { ...clamped, valid: true } : { x: pos.x, y: pos.y, valid: false };
      this.drag = { kind: 'cueball', id: event.pointerId, lastValid: clamped ?? { x: cue.x, y: cue.y } };
      this.canvas?.setPointerCapture?.(event.pointerId);
      manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: 0, cuePos: this.drag.lastValid }, { force: true });
      this.draw();
      return;
    }

    if (this.placingCue) {
      if (!canPlace(table.balls, pos.x, pos.y, { headOnly })) {
        ui?.notifications?.warn?.('Здесь нельзя поставить биток');
        return;
      }
      this.placingCue = false;
      void manager.action('place', { tableId: this.tableId, x: pos.x, y: pos.y })
        .then(() => {
          this.audio.playUI('place');
          this.refresh();
        })
        .catch(error => {
          this.placingCue = true;
          ui?.notifications?.error?.(error.message);
          this.refresh();
        });
      return;
    }

    if (!cue || cue.pocketed) return;
    const dx = Math.cos(this.angle), dy = Math.sin(this.angle);
    const rx = pos.x - cue.x, ry = pos.y - cue.y;
    const along = rx * dx + ry * dy;
    const across = Math.abs(rx * dy - ry * dx);

    if (along < -10 && along > -235 && across < 22) {
      this.drag = { kind: 'shaft', id: event.pointerId, start: pos };
      this.pull = 0;
      this.power = 5;
      this.canvas?.setPointerCapture?.(event.pointerId);
      this.updatePowerUI();
      this.draw();
      return;
    }

    if (Math.hypot(rx, ry) > 3) {
      this.angle = Math.atan2(ry, rx);
    }
    this.drag = {
      kind: 'aim',
      id: event.pointerId,
      lastPointerAngle: Math.atan2(ry, rx)
    };
    this.canvas?.setPointerCapture?.(event.pointerId);
    manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: 0 });
    this.draw();
  }

  pointerMove(event) {
    const table = manager?.state?.tables?.[this.tableId];
    if (!this.canControl(table)) return;
    const pos = this.toBoard(event);
    this.hover = pos;
    const cue = table.balls.find(b => b.id === 0);

    if (!this.drag) {
      if (this.placingCue) this.draw();
      return;
    }
    if (event.pointerId != null && this.drag.id != null && event.pointerId !== this.drag.id) return;

    if (this.drag.kind === 'cueball') {
      const headOnly = table.placement === 'head';
      const clamped = clampCuePlacement(table.balls, pos.x, pos.y, { headOnly });
      if (clamped) {
        this.drag.lastValid = clamped;
        this.cuePreview = { ...clamped, valid: true };
      } else {
        this.cuePreview = { x: pos.x, y: pos.y, valid: false };
      }
      manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: 0, cuePos: this.drag.lastValid });
      this.draw();
      return;
    }

    if (this.drag.kind === 'shaft') {
      const dx = Math.cos(this.angle), dy = Math.sin(this.angle);
      const pull = -((pos.x - this.drag.start.x) * dx + (pos.y - this.drag.start.y) * dy);
      this.setPullDistance(pull);
      return;
    }

    if (this.drag.kind === 'aim' && cue && !cue.pocketed) {
      const rx = pos.x - cue.x, ry = pos.y - cue.y;
      if (Math.hypot(rx, ry) > 3) {
        const nextPointerAngle = Math.atan2(ry, rx);
        if (event.shiftKey) {
          const delta = Math.atan2(
            Math.sin(nextPointerAngle - this.drag.lastPointerAngle),
            Math.cos(nextPointerAngle - this.drag.lastPointerAngle)
          );
          this.angle += delta * 0.25;
        } else {
          this.angle = nextPointerAngle;
        }
        this.drag.lastPointerAngle = nextPointerAngle;
        manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: 0 });
      }
      this.draw();
    }
  }

  async pointerUp(event) {
    if (!this.drag) return;
    if (event.pointerId != null && this.drag.id != null && event.pointerId !== this.drag.id) return;
    if (!['aim', 'shaft', 'cueball'].includes(this.drag.kind)) return;

    const drag = this.drag;
    this.drag = null;
    if (this.canvas?.hasPointerCapture?.(event.pointerId)) {
      this.canvas.releasePointerCapture(event.pointerId);
    }

    const table = manager?.state?.tables?.[this.tableId];

    if (drag.kind === 'cueball') {
      const target = this.cuePreview?.valid ? this.cuePreview : drag.lastValid;
      this.draggingCueBall = false;
      this.cuePreview = null;
      if (!table || !this.canControl(table) || !target) {
        this.draw();
        return;
      }
      try {
        await manager.action('place', { tableId: this.tableId, x: target.x, y: target.y });
        this.audio.playUI('place');
      } catch (error) {
        ui?.notifications?.error?.(error.message);
      } finally {
        this.refresh();
      }
      return;
    }

    if (drag.kind === 'aim') {
      manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: 0 }, { force: true });
      if (this.needsRefresh) this.refresh();
      else this.draw();
      return;
    }

    if (drag.kind === 'shaft') {
      const shotPull = this.pull;
      this.pull = 0;
      if (shotPull < MIN_PULL) {
        this.power = 50;
        this.updatePowerUI();
        manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: 0 }, { force: true });
        if (this.needsRefresh) this.refresh();
        else this.draw();
        return;
      }
      this.updatePowerUI();
      await this.fireShot(shotPull);
    }
  }

  pointerCancel() {
    this.cancelActiveDrag();
  }

  cancelActiveDrag({ redraw = true } = {}) {
    this.drag = null;
    this.pull = 0;
    this.power = 50;
    this.draggingCueBall = false;
    this.cuePreview = null;
    this.updatePowerUI();
    if (redraw) {
      if (this.needsRefresh) this.refresh();
      else this.draw();
    }
  }

  setPullDistance(rawPull) {
    this.pull = clamp(Number(rawPull) || 0, 0, MAX_PULL);
    this.power = this.pull >= MIN_PULL
      ? Math.min(100, Math.max(5, Math.round(5 + ((this.pull - MIN_PULL) / (MAX_PULL - MIN_PULL)) * 95)))
      : 5;
    this.updatePowerUI();
    manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: this.pull });
    this.draw();
  }

  powerBarDown(event, bar) {
    void this.audio.unlock();
    if (event.button === 2) {
      if (this.drag) this.cancelActiveDrag();
      return;
    }
    if (event.button !== 0) return;
    const table = manager?.state?.tables?.[this.tableId];
    if (!this.canControl(table) || this.placingCue || this.draggingCueBall) return;
    event.preventDefault?.();
    const rect = bar.getBoundingClientRect();
    const span = Math.max(120, (rect.height || 260) * 0.65);
    this.drag = { kind: 'power', id: event.pointerId, startY: event.clientY, span };
    this.pull = 0;
    this.power = 5;
    bar.setPointerCapture?.(event.pointerId);
    this.updatePowerUI();
    this.draw();
  }

  spinPadDown(event, pad) {
    void this.audio.unlock();
    if (event.button !== 0) return;
    const table = manager?.state?.tables?.[this.tableId];
    if (!this.canControl(table)) return;
    event.preventDefault?.();
    this.drag = { kind: 'spin', id: event.pointerId, pad };
    pad.setPointerCapture?.(event.pointerId);
    this.updateSpinFromEvent(event, pad);
  }

  updateSpinFromEvent(event, pad) {
    const rect = pad.getBoundingClientRect();
    const rx = (rect.width || 96) * 0.40;
    const ry = (rect.height || 96) * 0.40;
    const cx = rect.left + (rect.width || 96) / 2;
    const cy = rect.top + (rect.height || 96) / 2;
    const nx = (event.clientX - cx) / rx;
    const ny = (event.clientY - cy) / ry;
    this.setSpin(nx, -ny);
  }

  setSpin(english, follow) {
    let e = Number.isFinite(english) ? english : 0;
    let f = Number.isFinite(follow) ? follow : 0;
    const mag = Math.hypot(e, f);
    if (mag > 1) {
      e /= mag;
      f /= mag;
    }
    this.english = Math.round(e * 100) / 100;
    this.follow = Math.round(f * 100) / 100;
    this.updateSpinUI();
    this.draw();
  }

  fineWheelDown(event, wheel) {
    void this.audio.unlock();
    if (event.button !== 0) return;
    const table = manager?.state?.tables?.[this.tableId];
    if (!this.canControl(table) || this.placingCue || this.draggingCueBall) return;
    event.preventDefault?.();
    this.drag = { kind: 'wheel', id: event.pointerId, lastY: event.clientY, wheel };
    wheel.setPointerCapture?.(event.pointerId);
  }

  handleDocPointerMove(event) {
    if (!this.drag) return;
    if (event.pointerId != null && this.drag.id != null && event.pointerId !== this.drag.id) return;
    if (this.drag.kind === 'power') {
      const pullRatio = clamp((event.clientY - this.drag.startY) / this.drag.span, 0, 1);
      this.setPullDistance(pullRatio * MAX_PULL);
    } else if (this.drag.kind === 'spin') {
      this.updateSpinFromEvent(event, this.drag.pad);
    } else if (this.drag.kind === 'wheel') {
      const deltaY = event.clientY - this.drag.lastY;
      this.drag.lastY = event.clientY;
      this.nudgeAngle(deltaY * (event.shiftKey ? 0.0007 : 0.0022));
    }
  }

  async handleDocPointerUp(event) {
    if (!this.drag) return;
    if (event.pointerId != null && this.drag.id != null && event.pointerId !== this.drag.id) return;
    if (!['power', 'spin', 'wheel'].includes(this.drag.kind)) return;

    const drag = this.drag;
    this.drag = null;

    if (drag.kind === 'spin') {
      this.audio.playUI('chalk');
      if (this.needsRefresh) this.refresh();
      return;
    }
    if (drag.kind === 'wheel') {
      manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: 0 }, { force: true });
      if (this.needsRefresh) this.refresh();
      return;
    }
    if (drag.kind === 'power') {
      const shotPull = this.pull;
      this.pull = 0;
      if (shotPull < MIN_PULL) {
        this.power = 50;
        this.updatePowerUI();
        manager?.broadcastAim?.(this.tableId, { angle: this.angle, pull: 0 }, { force: true });
        if (this.needsRefresh) this.refresh();
        else this.draw();
        return;
      }
      this.updatePowerUI();
      await this.fireShot(shotPull);
    }
  }

  async fireShot(shotPull) {
    const table = manager?.state?.tables?.[this.tableId];
    if (!this.canControl(table) || this.placingCue || this.draggingCueBall) {
      this.draw();
      return;
    }
    this.pendingShot = true;
    this.draw();
    const shot = {
      angle: this.angle,
      power: this.power,
      english: this.english,
      follow: this.follow
    };
    try {
      await manager.action('shot', { tableId: this.tableId, shot, pull: shotPull });
    } catch (error) {
      ui?.notifications?.error?.(error.message);
    } finally {
      this.pendingShot = false;
      this.power = 50;
      this.refresh();
    }
  }

  updatePowerUI() {
    const fill = this.element?.querySelector?.('[data-power-fill]');
    const handle = this.element?.querySelector?.('[data-power-handle]');
    const label = this.element?.querySelector?.('[data-power-text]');
    const bar = this.element?.querySelector?.('[data-power-bar]');
    const pct = Math.round((this.pull / MAX_PULL) * 100);
    if (fill) fill.style.height = `${pct}%`;
    if (handle) handle.style.top = `${pct}%`;
    const activePull = this.drag?.kind === 'power' || this.drag?.kind === 'shaft';
    if (bar) bar.classList.toggle('ap-power-cancelling', activePull && this.pull < MIN_PULL);
    if (label) {
      label.textContent = activePull
        ? (this.pull >= MIN_PULL ? `${this.power}%` : 'Отмена')
        : 'Тяни';
    }
  }

  updateSpinUI() {
    const dot = this.element?.querySelector?.('[data-spin-dot]');
    const label = this.element?.querySelector?.('[data-spin-label]');
    if (dot) {
      dot.style.left = `${50 + this.english * 38}%`;
      dot.style.top = `${50 - this.follow * 38}%`;
    }
    if (label) label.textContent = describeSpin(this.english, this.follow);
  }

  draw(frameBalls = null, pocketFX = [], strikeCue = null) {
    if (!this.canvas) return;
    const table = manager?.state?.tables?.[this.tableId];
    if (!table) return;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;

    const cueOverride = this.draggingCueBall && this.cuePreview?.valid ? this.cuePreview : null;
    const balls = frameBalls
      ? frameBalls.map(ball => ({ id: ball.id, x: ball.x, y: ball.y, pocketed: false }))
      : table.balls.filter(b => !b.pocketed).map(b => (
        b.id === 0 && cueOverride ? { ...b, x: cueOverride.x, y: cueOverride.y } : b
      ));

    const legalTargets = table.breakShot || table.mode === 'practice' ? null : legalTargetIds(table);
    drawScene(ctx, balls, {
      aim: this.canControl(table),
      showGuides: this.guides,
      angle: this.angle,
      power: this.power,
      pull: this.pull,
      placingCue: this.placingCue,
      draggingCueBall: this.draggingCueBall,
      cuePreview: this.cuePreview,
      ballInHand: Boolean(table.ballInHand || table.mode === 'practice'),
      placement: table.placement,
      hover: this.hover,
      english: this.english,
      follow: this.follow,
      feltTheme: this.feltTheme,
      legalTargets,
      ballRotations: this.rotations,
      remoteAim: !this.canControl(table) && !this.anim ? this.remoteAim : null,
      strikeCue,
      pocketFX,
      now: globalThis.performance?.now?.() ?? Date.now()
    });
  }
}

Hooks.once('init', () => {
  const themeChoices = Object.fromEntries(Object.entries(FELT_THEMES).map(([k, v]) => [k, v.label]));
  game.settings.register(ID, 'soundEnabled', {
    name: 'Звуки бильярда',
    hint: 'Включить звуковые эффекты ударов и интерфейса',
    scope: 'client', config: true, type: Boolean, default: true,
    onChange: () => manager?.app?.syncSettingsFromGame()
  });
  game.settings.register(ID, 'soundVolume', {
    name: 'Громкость звуков (%)',
    hint: 'Громкость ударов кия, шаров, бортов и луз',
    scope: 'client', config: true, type: Number, range: { min: 0, max: 100, step: 5 }, default: 80,
    onChange: () => manager?.app?.syncSettingsFromGame()
  });
  game.settings.register(ID, 'uiSoundsEnabled', {
    name: 'Сигналы интерфейса',
    hint: 'Мягкие уведомления о начале хода, фолах и победе',
    scope: 'client', config: true, type: Boolean, default: true,
    onChange: () => manager?.app?.syncSettingsFromGame()
  });
  game.settings.register(ID, 'stereoSound', {
    name: 'Стерео-панорама по столу',
    hint: 'Распределяет звук ударов между левым и правым каналом',
    scope: 'client', config: true, type: Boolean, default: true,
    onChange: () => manager?.app?.syncSettingsFromGame()
  });
  game.settings.register(ID, 'feltTheme', {
    name: 'Цвет сукна',
    hint: 'Оформление бильярдного стола на вашем клиенте',
    scope: 'client', config: true, type: String, choices: themeChoices, default: 'emerald',
    onChange: () => manager?.app?.syncSettingsFromGame()
  });
  game.settings.register(ID, 'showGuides', {
    name: 'Подсказка траектории',
    hint: 'Показывать линии прицеливания и отскока',
    scope: 'client', config: true, type: Boolean, default: true,
    onChange: () => manager?.app?.syncSettingsFromGame()
  });
  game.settings.register(ID, 'autoResetSpin', {
    name: 'Автосброс подкрутки',
    hint: 'Возвращать точку удара в центр битка после удара',
    scope: 'client', config: true, type: Boolean, default: true,
    onChange: () => manager?.app?.syncSettingsFromGame()
  });
  game.settings.register(ID, 'worldState', {
    name: 'Сохранённые партии',
    scope: 'world', config: false, type: Object, default: { revision: 0, tables: {} },
    onChange: value => manager?.applyState(value)
  });

  game.keybindings.register(ID, 'open', {
    name: 'Открыть бильярдную',
    hint: 'Открывает лобби бильярдных столов',
    editable: [{ key: 'KeyB', modifiers: ['Control', 'Shift'] }],
    onDown: () => { manager?.open(); return true; },
    restricted: false
  });

  const mod = game.modules.get(ID);
  if (mod) mod.api = { open: (tableId = null) => manager?.open(tableId) };

  Hooks.on('getSceneControlButtons', controls => {
    if (!controls?.tokens?.tools) return;
    controls.tokens.tools.aerialPool = {
      name: 'aerialPool',
      title: 'Бильярдная',
      icon: 'fa-solid fa-pool-8-ball',
      order: 1000,
      button: true,
      visible: true,
      onChange: () => manager?.open()
    };
  });
});

Hooks.once('ready', () => {
  manager = new PoolManager();
  void manager.init();
  const mod = game.modules.get(ID);
  if (mod) mod.api = { open: (tableId = null) => manager.open(tableId) };
});
