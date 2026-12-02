import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL('module.json', root), 'utf8'));

function loadModuleIntoEnv(env) {
  const mods = {};
  env.__mods = mods;
  const files = [
    'scripts/table-geometry.js',
    'scripts/physics.js',
    'scripts/animation.js',
    'scripts/rules.js',
    'scripts/audio.js',
    'scripts/renderer.js'
  ];
  for (const file of files) {
    let code = fs.readFileSync(new URL(file, root), 'utf8');
    const exports = [];
    const reExports = [];
    code = code
      .replace(/^import\s+[\s\S]*?from\s+['"](\.[^'"]+)['"];\r?\n?/gm, '')
      .replace(/^export\s*\{([\s\S]*?)\}\s*from\s+['"](\.[^'"]+)['"];\r?\n?/gm, (_m, names, spec) => {
        for (const item of names.split(',').map(s => s.trim()).filter(Boolean)) reExports.push([spec, item]);
        return '';
      })
      .replace(/^export\s+(const|let|var|function|class)\s+([A-Za-z0-9_$]+)/gm, (_m, kw, name) => {
        exports.push(name);
        return `${kw} ${name}`;
      });
    const rePart = reExports.map(([spec, name]) => `${name}: __mods['${spec}'].${name}`).join(', ');
    const wrapped = `(() => {\n${code}\nreturn Object.assign({${exports.join(', ')}}, {${rePart}});\n})()`;
    const exported = vm.runInContext(wrapped, env);
    mods[`./${file.replace('scripts/', '')}`] = exported;
    Object.assign(env, exported);
  }
  const mainCode = fs.readFileSync(new URL('scripts/main.js', root), 'utf8')
    .replace(/^import\s+[\s\S]*?from\s+['"](\.[^'"]+)['"];\r?\n?/gm, '');
  vm.runInContext(mainCode, env);
}

const users = [
  { id: 'gm', name: 'ГМ', isGM: true, active: true },
  { id: 'p2', name: 'Второй', isGM: false, active: true },
  { id: 'observer', name: 'Зритель', isGM: false, active: true }
];
const fresh = () => ({ revision: 0, tables: {} });

function makeNetwork() {
  const stored = { worldState: fresh() };
  const events = new Map();
  const settingsListeners = new Set();
  let nextId = 0;
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function makeClient(user) {
    const hooks = {};
    const module = {};
    const localSettings = new Map();
    const game = {
      user,
      users: { activeGM: users[0], get: id => users.find(x => x.id === id) },
      modules: { get: () => module },
      settings: {
        register: (_id, key, config) => {
          if (key === 'worldState') settingsListeners.add(config.onChange);
          else if (!localSettings.has(key)) localSettings.set(key, config.default);
        },
        get: (_, key) => key === 'worldState' ? stored.worldState : localSettings.get(key),
        set: async (_, key, val) => {
          if (key === 'worldState') {
            stored.worldState = structuredClone(val);
            for (const cb of settingsListeners) queueMicrotask(() => cb(structuredClone(val)));
          } else {
            localSettings.set(key, val);
          }
        }
      },
      keybindings: { register: () => {} },
      socket: {
        on: (channel, fn) => events.set(`${channel}/${user.id}`, fn),
        emit: (channel, data) => {
          for (const [key, callback] of events) {
            if (key.startsWith(`${channel}/`) && !key.endsWith('/' + user.id)) {
              queueMicrotask(() => callback(structuredClone(data), user.id));
            }
          }
        }
      }
    };
    class FakeApp {
      constructor() { this.rendered = false; this.tableId = null; }
      render() { return Promise.resolve(this); }
      _onRender() {}
      _onClose() {}
    }
    const context = vm.createContext({
      game, structuredClone, console, performance, setTimeout, clearTimeout, window: {},
      requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
      Hooks: { once: (key, fn) => (hooks[key] ??= []).push(fn), on: (key, fn) => (hooks[key] ??= []).push(fn), events: hooks },
      ui: { notifications: { warn: () => {}, info: () => {}, error: m => { throw new Error(m); } } },
      foundry: {
        applications: { api: { ApplicationV2: FakeApp, DialogV2: { prompt: async () => null, confirm: async () => true } } },
        utils: { randomID: () => `t${++nextId}` }
      }
    });
    loadModuleIntoEnv(context);
    hooks.init.forEach(fn => fn());
    hooks.ready.forEach(fn => fn());
    return context;
  }

  const get = (context, code) => vm.runInContext(code, context);
  return { makeClient, get, stored, sleep };
}

test('манифест регистрирует socket namespace v2.0.0 для Foundry v13', () => {
  assert.equal(manifest.version, '2.0.0');
  assert.equal(manifest.socket, true);
  assert.equal(manifest.compatibility.minimum, '13');
});

test('три клиента: стол, игра, живой aim не меняет worldState, удаление стола возвращает зрителя в лобби', async () => {
  const { makeClient, get, stored, sleep } = makeNetwork();
  const gm = makeClient(users[0]);
  const p2 = makeClient(users[1]);
  const observer = makeClient(users[2]);

  await get(p2, `manager.action('create', { title: 'Партия игрока' })`);
  await sleep(10);
  const id = Object.keys(stored.worldState.tables)[0];
  assert.ok(id);
  assert.deepEqual(stored.worldState.tables[id].seats, ['p2', null]);
  assert.equal(get(observer, 'manager.state.revision'), 1);

  await get(observer, `manager.action('seat', { tableId: '${id}' })`);
  await sleep(10);
  await get(gm, `manager.action('start', { tableId: '${id}' })`);
  await sleep(10);
  assert.equal(stored.worldState.tables[id].status, 'playing');

  // Observer opens table and watches live aim from shooter p2.
  get(observer, `manager.open('${id}')`);
  get(observer, `manager.app.rendered = true; manager.app.draw = () => {};`);
  const revBeforeAim = stored.worldState.revision;
  get(p2, `manager.broadcastAim('${id}', { angle: 1.25, pull: 44 }, { force: true })`);
  await sleep(10);
  assert.equal(stored.worldState.revision, revBeforeAim, 'Live aim must not bump revision or persist worldState');
  assert.equal(get(observer, 'manager.app.remoteAim.angle'), 1.25);
  assert.equal(get(observer, 'manager.app.remoteAim.pull'), 44);

  await get(p2, `manager.action('shot', { tableId: '${id}', shot: { angle: 0, power: 70, english: 0, follow: 0 } })`);
  await sleep(20);
  assert.equal(stored.worldState.tables[id].shotCount, 1);
  assert.equal(get(observer, 'manager.state.revision'), stored.worldState.revision);

  await get(gm, `manager.action('remove', { tableId: '${id}' })`);
  await sleep(10);
  assert.equal(get(observer, 'manager.app.tableId'), null);
  for (const c of [gm, p2, observer]) {
    assert.equal(get(c, `Object.keys(manager.state.tables).length`), 0);
    assert.equal(get(c, `manager.state.revision`), stored.worldState.revision);
  }
});

test('тренировка: одиночный стол запускается сразу и поддерживает rerack', async () => {
  const { makeClient, get, stored, sleep } = makeNetwork();
  const gm = makeClient(users[0]);
  const p2 = makeClient(users[1]);

  await get(p2, `manager.action('create', { title: 'Разминка', mode: 'practice' })`);
  await sleep(10);
  const id = Object.keys(stored.worldState.tables)[0];
  assert.equal(stored.worldState.tables[id].mode, 'practice');
  assert.equal(stored.worldState.tables[id].status, 'playing');
  await assert.rejects(() => get(gm, `manager.action('seat', { tableId: '${id}' })`), /один игрок/);
  await get(p2, `manager.action('rerack', { tableId: '${id}' })`);
  await sleep(10);
  assert.equal(stored.worldState.tables[id].shotCount, 0);
});

test('ошибочная клиентская команда получает явный отказ от ГМа', async () => {
  const { makeClient, get } = makeNetwork();
  makeClient(users[0]);
  const p2 = makeClient(users[1]);
  await assert.rejects(() => get(p2, `manager.action('seat', { tableId: 'nonexistent' })`), /Стол не найден/);
});

test('onSocket опирается на senderId и отклоняет подделанные userId/hostId/aim в payload', async () => {
  const { makeClient, get, stored, sleep } = makeNetwork();
  const gm = makeClient(users[0]);
  const p2 = makeClient(users[1]);
  const observer = makeClient(users[2]);

  await get(p2, `manager.action('create', { title: 'Дружеский матч' })`);
  await sleep(10);
  const id = Object.keys(stored.worldState.tables)[0];
  await get(observer, `manager.action('seat', { tableId: '${id}' })`);
  await get(gm, `manager.action('start', { tableId: '${id}' })`);
  await sleep(10);

  // Player p2 tries to spoof GM id in request payload: host checks senderId ('p2') and keeps the table.
  get(p2, `game.socket.emit('module.aerial-pool', { type: 'request', userId: 'gm', action: 'remove', payload: { tableId: '${id}' } })`);
  await sleep(15);
  assert.ok(stored.worldState.tables[id], 'Поддельный userId не должен позволять удаление стола');

  // Non-GM tries to spoof host state broadcast.
  get(p2, `game.socket.emit('module.aerial-pool', { type: 'state', hostId: 'gm', state: { revision: 9999, tables: {} } })`);
  await sleep(15);
  assert.ok(get(observer, `manager.state.tables['${id}']`), 'Поддельный hostId должен игнорироваться');

  // Spectator tries to spoof shooter aim.
  get(gm, `manager.open('${id}')`);
  get(gm, `manager.app.rendered = true; manager.app.draw = () => {};`);
  get(observer, `game.socket.emit('module.aerial-pool', { type: 'aim', tableId: '${id}', userId: 'p2', angle: 2.2, pull: 90 })`);
  await sleep(10);
  assert.equal(get(gm, 'manager.app.remoteAim'), null);
});

test('commit откатывает или восстанавливает состояние при ошибке записи worldState', async () => {
  const { makeClient, get, stored, sleep } = makeNetwork();
  const gm = makeClient(users[0]);
  const p2 = makeClient(users[1]);

  await get(p2, `manager.action('create', { title: 'Откат' })`);
  await sleep(10);
  const id = Object.keys(stored.worldState.tables)[0];
  await get(gm, `manager.action('seat', { tableId: '${id}' })`);
  await get(gm, `manager.action('start', { tableId: '${id}' })`);
  await sleep(10);

  const revBefore = get(gm, 'manager.state.revision');
  const cueBeforeX = get(gm, `manager.state.tables['${id}'].balls.find(b => b.id === 0).x`);

  // Simulate worldState persistence failures (twice to exhaust shot retry).
  get(gm, `
    const origSet = game.settings.set;
    let failCount = 3;
    game.settings.set = async (mod, key, val) => {
      if (key === 'worldState' && failCount-- > 0) throw new Error('Storage unavailable');
      return origSet(mod, key, val);
    };
  `);

  // Non-shot failure leaves host revision untouched.
  await assert.rejects(() => get(p2, `manager.action('place', { tableId: '${id}', x: 260, y: 295 })`), /Storage unavailable/);
  assert.equal(get(gm, 'manager.state.revision'), revBefore);

  // Shot failure retries once, fails again, then broadcasts recovery state restoring balls on host & client.
  await assert.rejects(
    () => get(p2, `manager.action('shot', { tableId: '${id}', shot: { angle: 0, power: 60, english: 0, follow: 0 } })`),
    /Storage unavailable/
  );
  await sleep(20);
  assert.equal(get(gm, `manager.state.tables['${id}'].shotCount`), 0);
  assert.equal(get(gm, `manager.state.tables['${id}'].balls.find(b => b.id === 0).x`), cueBeforeX);
  assert.equal(get(p2, `manager.state.tables['${id}'].shotCount`), 0);
  assert.equal(get(p2, 'manager.state.revision'), get(gm, 'manager.state.revision'));
});

test('userConnected очищает presence при отключении и fast-fails при разорванном сокете', async () => {
  const { makeClient, get, sleep } = makeNetwork();
  const gm = makeClient(users[0]);
  const p2 = makeClient(users[1]);
  const observer = makeClient(users[2]);

  await get(p2, `manager.action('create', { title: 'Наблюдение' })`);
  await sleep(10);
  const id = get(gm, 'Object.keys(manager.state.tables)[0]');
  get(observer, `manager.open('${id}')`);
  await sleep(10);
  assert.equal(get(gm, `manager.watchers('${id}')`), 1);

  // Fire Foundry v13 userConnected(user, false) on disconnect: prunes presence without state churn.
  assert.equal(get(gm, `manager.presence.get('${id}')?.has('observer')`), true);
  get(gm, `
    globalThis.__gmEmits = [];
    const origEmit = game.socket.emit;
    game.socket.emit = (ch, data) => { globalThis.__gmEmits.push(data); return origEmit(ch, data); };
    for (const fn of Hooks.events.userConnected ?? []) fn(game.users.get('observer'), false);
  `);
  assert.equal(get(gm, `manager.presence.get('${id}')?.has('observer')`), false);
  assert.equal(get(gm, `manager.watchers('${id}')`), 0);
  assert.equal(get(gm, `globalThis.__gmEmits.length`), 0);

  // When socket is disconnected, player action rejects fast instead of waiting 9s timeout.
  get(p2, `game.socket.connected = false;`);
  await assert.rejects(() => get(p2, `manager.action('seat', { tableId: '${id}' })`), /Нет соединения/);
  get(p2, `game.socket.connected = true;`);
});

test('applyState сохраняет анимацию при изменении другого стола и отменяет при изменении или удалении активного', () => {
  const { makeClient, get } = makeNetwork();
  const gm = makeClient(users[0]);
  const s1 = {
    revision: 1,
    tables: {
      t1: { id: 't1', title: 'A', mode: 'match', seats: ['gm', 'p2'], status: 'playing', shooter: 0, shotCount: 1, updated: 10, balls: [] },
      t2: { id: 't2', title: 'B', mode: 'match', seats: ['observer', null], status: 'waiting', shooter: 0, shotCount: 0, updated: 10, balls: [] }
    }
  };
  vm.runInContext(`manager.state = ${JSON.stringify(s1)}; manager.open('t1'); manager.app.anim = { frames: [], events: [], duration: 100 };`, gm);
  let cancels = 0;
  vm.runInContext(`manager.app.cancelFrame = () => { globalThis.__cancels = (globalThis.__cancels || 0) + 1; manager.app.anim = null; };`, gm);

  // Unrelated table t2 changes: t1 playback MUST stay active!
  const s2 = structuredClone(s1);
  s2.revision = 2;
  s2.tables.t2.seats[1] = 'p2';
  s2.tables.t2.updated = 20;
  vm.runInContext(`manager.applyState(${JSON.stringify(s2)});`, gm);
  cancels = get(gm, `globalThis.__cancels || 0`);
  assert.equal(cancels, 0);
  assert.ok(get(gm, `manager.app.anim`), 'Unrelated table update must keep active playback');

  // Rollback/update on active table t1 cancels animation.
  const s3 = structuredClone(s2);
  s3.revision = 3;
  s3.tables.t1.shotCount = 0;
  s3.tables.t1.updated = 30;
  vm.runInContext(`manager.applyState(${JSON.stringify(s3)});`, gm);
  assert.equal(get(gm, `globalThis.__cancels || 0`), 1);
  assert.equal(get(gm, `manager.app.anim`), null);

  // Removal of active table t1 also cancels animation.
  const s4 = structuredClone(s3);
  s4.revision = 4;
  delete s4.tables.t1;
  vm.runInContext(`manager.app.anim = { frames: [], events: [], duration: 100 }; manager.applyState(${JSON.stringify(s4)});`, gm);
  assert.equal(get(gm, `globalThis.__cancels || 0`), 2);
});
