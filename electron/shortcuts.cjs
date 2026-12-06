const actions = ['toggleRecognition', 'toggleCanvas', 'clear'];
const validKey = /^(?:(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:Super\+)?)(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Up|Down|Left|Right)$/;

function createShortcuts(system, dispatch) {
  let active = new Map();

  function apply(bindings, persist = () => {}) {
    const next = new Map();
    for (const action of actions) {
      const key = bindings?.[action];
      if (!key) continue;
      if (typeof key !== 'string' || !validKey.test(key) ||
          !(key.includes('+') || /^F\d+$/.test(key))) {
        return { ok: false, action, message: '请选择组合键或功能键。' };
      }
      if (next.has(key)) return { ok: false, action, message: '两个操作使用了相同的快捷键。' };
      next.set(key, action);
    }

    const added = [];
    let registering;
    try {
      for (const [key, action] of next) {
        if (active.has(key)) continue;
        registering = action;
        if (!system.register(key, () => dispatch(active.get(key), key))) {
          throw new Error('此快捷键无法注册，请换一个组合。');
        }
        added.push(key);
      }
      registering = undefined;
      persist(Object.fromEntries(Array.from(next, ([key, action]) => [action, key])));
    } catch (error) {
      for (const key of added) system.unregister(key);
      return { ok: false, action: registering, message: registering ? '此快捷键无法注册，请换一个组合。' : error.message };
    }
    for (const key of active.keys()) if (!next.has(key)) system.unregister(key);
    active = next;
    return { ok: true };
  }
  function restore(bindings) {
    const restored = {};
    let failure;
    for (const action of actions) {
      if (!bindings?.[action]) continue;
      const result = apply({ ...restored, [action]: bindings[action] });
      if (result.ok) restored[action] = bindings[action];
      else failure ??= result;
    }
    return failure;
  }
  return { apply, restore };
}

module.exports = { createShortcuts };
