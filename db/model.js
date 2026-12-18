const { newId, validId } = require('./id');
const { isDeepStrictEqual } = require('node:util');
const models = new Map();
const Id = Symbol('CHAR(24)');

class Table {
  constructor(columns, options = {}) {
    this.columns = Object.fromEntries(Object.entries(columns).map(([key, field]) => [key, spec(field)]));
    this.indexes = [];
    this.computed = {};
    this.options = options;
  }
  index(columns, options = {}) {
    this.indexes.push({ keys: Object.keys(columns), ...options });
  }
  virtual(key) {
    return {
      get: (fn) => {
        this.computed[key] = fn;
      }
    };
  }
}
function spec(field) {
  if (typeof field === 'function' || field === Id || Array.isArray(field) || field instanceof Table)
    return { type: field };
  if (!Object.hasOwn(field, 'type')) return { type: new Table(field) };
  return field;
}
function invalid(key) {
  const message = 'Invalid value for ' + key;
  throw Object.assign(new Error(message), {
    name: 'ValidationError',
    status: 400,
    errors: { [key]: { message } }
  });
}
function convert(key, def, value, validate) {
  const { type } = def;
  if (value == null) {
    if (validate && def.required) invalid(key);
    return value;
  }
  if (type === String) {
    if (typeof value === 'object') invalid(key);
    value = String(value);
    if (def.trim) value = value.trim();
    if (def.lowercase) value = value.toLowerCase();
    if (def.uppercase) value = value.toUpperCase();
  } else if (type === Id) {
    value = value?._id ?? value;
    if (!validId(value)) invalid(key);
    value = value.toLowerCase();
  } else if (type === Number) {
    value = Number(value);
    if (!Number.isFinite(value)) invalid(key);
  } else if (type === Boolean) {
    if (![true, false, 1, 0, 'true', 'false', '1', '0'].includes(value)) invalid(key);
    value = [true, 1, 'true'].includes(value);
  } else if (type === Date) {
    value = new Date(value);
    if (!Number.isFinite(+value)) invalid(key);
  } else if (Array.isArray(type)) {
    if (!Array.isArray(value)) invalid(key);
    value = value.map((v) => convert(key, spec(type[0]), v, validate));
  } else if (type instanceof Table) {
    value = normalize(type, value, true, validate);
  } else if (type === Map) {
    value = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, convert(key, def.of, v, validate)]));
  }
  if (validate) {
    const rule = Array.isArray(def.validate) ? def.validate[0] : def.validate?.validator || def.validate;
    const pattern = Array.isArray(def.match) ? def.match[0] : def.match;
    if (
      (def.required && value === '') ||
      value < def.min ||
      value > def.max ||
      value.length > def.maxlength ||
      value.length < def.minlength ||
      (def.enum && ![value].flat().every((v) => def.enum.includes(v))) ||
      (pattern && value && !pattern.test(value)) ||
      (rule && !rule(value))
    )
      invalid(key);
  }
  return value;
}
function normalize(table, data, defaults = false, validate = false) {
  const out = {};
  for (const [key, def] of Object.entries(table.columns)) {
    let value = data[key];
    if (value === undefined && defaults) {
      if (Object.hasOwn(def, 'default'))
        value = typeof def.default === 'function' ? def.default() : structuredClone(def.default);
      else if (Array.isArray(def.type)) value = [];
    }
    if (value !== undefined || (validate && defaults)) {
      const converted = convert(key, def, value, validate);
      if (converted !== undefined) out[key] = converted;
    }
  }
  return out;
}

class Row {
  #original;
  constructor(data = {}, loaded = false) {
    const { table } = this.constructor;
    Object.assign(this, loaded ? data : normalize(table, { _id: newId(), ...data }, true));
    if (loaded) this.#original = structuredClone(data);
  }
  get id() {
    return this._id;
  }
  set(fields) {
    Object.assign(this, normalize(this.constructor.table, fields));
    return this;
  }
  toObject() {
    const out = { ...this };
    for (const key of Object.keys(this.constructor.table.computed)) out[key] = this[key];
    return out;
  }
  toJSON() {
    return this.toObject();
  }
  async include(path, select) {
    await require('./mysql').transaction((cx) =>
      require('./relations').include(cx, this.constructor.table, [this], { path, select })
    );
    return this;
  }
  async validate() {
    normalize(this.constructor.table, this, true, true);
  }
  async save() {
    const Model = this.constructor;
    if (!this.#original) {
      const result = await require('./store').insert(Model, [this]);
      Object.assign(this, result[0]);
    } else {
      const fields = {};
      for (const key of Object.keys(Model.table.columns)) {
        if (
          !isDeepStrictEqual(structuredClone(this[key]), this.#original[key]) &&
          !Model.table.columns[key].immutable
        )
          fields[key] = this[key] ?? null;
      }
      const filter = { _id: this._id };
      if (Model.table.options.optimisticConcurrency) filter.__v = this.#original.__v;
      const result = await Model.updateOne(filter, fields);
      if (!result.matchedCount) throw Object.assign(new Error('Concurrent change'), { name: 'VersionError' });
      this.__v = (this.__v || 0) + 1;
    }
    this.#original = structuredClone({ ...this });
    return this;
  }
  static query(action, filter = {}, changes, options) {
    const { Query } = require('./store');
    return new Query(this, action, filter, changes, options);
  }
  static find(f) {
    return this.query('list', f);
  }
  static findOne(f) {
    return this.query('one', f);
  }
  static findById(id) {
    return this.findOne({ _id: id });
  }
  static count(f) {
    return this.query('count', f);
  }
  static exists(f) {
    return this.findOne(f).select('_id').lean();
  }
  static distinct(field, f) {
    return this.query('distinct', f, field);
  }
  static findOneAndUpdate(f, u, o) {
    return this.query('change', f, u, o);
  }
  static findByIdAndUpdate(id, u, o) {
    return this.findOneAndUpdate({ _id: id }, u, o);
  }
  static updateOne(f, u, o) {
    return this.query('update', f, u, o);
  }
  static updateMany(f, u, o) {
    return this.query('updateMany', f, u, o);
  }
  static findOneAndDelete(f) {
    return this.query('remove', f);
  }
  static findByIdAndDelete(id) {
    return this.findOneAndDelete({ _id: id });
  }
  static deleteOne(f) {
    return this.query('delete', f);
  }
  static deleteMany(f) {
    return this.query('deleteMany', f);
  }
  static insertMany(data) {
    return require('./store').insert(this, data);
  }
  static async create(data) {
    const rows = await this.insertMany([data].flat());
    return Array.isArray(data) ? rows : rows[0];
  }
}

function define(name, table) {
  class Model extends Row {}
  table.name = name;
  table.sql =
    name
      .replace(/([a-z])([A-Z])/g, '$1_$2')
      .toLowerCase()
      .replace(/y$/, 'ie') + 's';
  if (name === 'Holiday') table.sql = 'holidays';
  if (name === 'Attendance') table.sql = 'attendance';
  table.columns = {
    _id: { type: Id, immutable: true },
    ...table.columns,
    __v: { type: Number, default: 0, immutable: true }
  };
  if (table.options.timestamps)
    Object.assign(table.columns, { createdAt: { type: Date, immutable: true }, updatedAt: { type: Date } });
  for (const [key, def] of Object.entries(table.columns)) {
    if (def.unique || def.index) table.index({ [key]: 1 }, { unique: def.unique });
  }
  for (const [key, get] of Object.entries(table.computed))
    Object.defineProperty(Model.prototype, key, { get });
  Model.table = table;
  Model.modelName = name;
  models.set(name, Model);
  return Model;
}
module.exports = { Table, Id, models, define, normalize, spec };
