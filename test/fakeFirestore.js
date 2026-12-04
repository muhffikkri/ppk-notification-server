/**
 * Firestore tiruan seperlunya untuk menguji alur aksi pembayaran tanpa
 * emulator. Hanya mendukung operasi yang dipakai `backendActions`:
 * get/set/update/delete, `where` sederhana, `orderBy`, `limit`, dan
 * `runTransaction` yang langsung menulis.
 */
const DELETE = Symbol("field-delete");
const DELETE_FIELD = { delete: () => DELETE };

function applyPatch(target, patch) {
  for (const [field, value] of Object.entries(patch)) {
    if (value === DELETE) delete target[field];
    else target[field] = structuredClone(value);
  }
}

function matches(data, { field, op, value }) {
  const actual = data[field];
  if (op === "==") return actual === value;
  if (op === "in") return Array.isArray(value) && value.includes(actual);
  if (op === "<") return actual < value;
  if (op === "<=") return actual <= value;
  if (op === ">") return actual > value;
  if (op === ">=") return actual >= value;
  throw new Error(`Operator ${op} tidak didukung fake Firestore`);
}

export function createFakeDb() {
  const store = new Map();
  const keyOf = (collection, id) => `${collection}/${id}`;

  function rowsOf(collection) {
    const prefix = collection + "/";
    return [...store.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ id: key.slice(prefix.length), data: value }));
  }

  function snapshotOf(collection, id) {
    const value = store.get(keyOf(collection, id));
    return {
      id,
      exists: value !== undefined,
      data: () => (value === undefined ? undefined : structuredClone(value)),
      get: (field) => (value === undefined ? undefined : structuredClone(value[field])),
    };
  }

  function doc(collection, id) {
    const key = keyOf(collection, id);
    return {
      id,
      get: async () => snapshotOf(collection, id),
      set: async (value) => {
        store.set(key, structuredClone(value));
      },
      update: async (patch) => {
        const current = store.get(key);
        if (current === undefined) throw new Error(`Dokumen ${key} tidak ada`);
        const next = structuredClone(current);
        applyPatch(next, patch);
        store.set(key, next);
      },
      delete: async () => {
        store.delete(key);
      },
    };
  }

  function query(collection, conditions = [], orders = [], max = Infinity) {
    return {
      where: (field, op, value) =>
        query(collection, [...conditions, { field, op, value }], orders, max),
      orderBy: (field) => query(collection, conditions, [...orders, field], max),
      limit: (value) => query(collection, conditions, orders, value),
      get: async () => {
        let rows = rowsOf(collection).filter((row) =>
          conditions.every((condition) => matches(row.data, condition)),
        );
        for (const field of orders) {
          rows = [...rows].sort((a, b) => (a.data[field] < b.data[field] ? -1 : 1));
        }
        rows = rows.slice(0, max);
        return { docs: rows.map((row) => snapshotOf(collection, row.id)) };
      },
    };
  }

  return {
    collection: (name) => ({ doc: (id) => doc(name, id), ...query(name) }),
    getAll: async (...refs) => Promise.all(refs.map((ref) => ref.get())),
    runTransaction: async (fn) =>
      fn({
        get: (ref) => ref.get(),
        set: (ref, value) => ref.set(value),
        update: (ref, patch) => ref.update(patch),
        delete: (ref) => ref.delete(),
      }),
  };
}

export const fakeFieldValue = DELETE_FIELD;
