const { Table, define, Id } = require('../db/model');

const ConditionSchema = new Table({
  owner_id: { type: Id, ref: 'User', required: true, index: true },
  type: { type: String, enum: ['MEDICAL', 'DENTAL'], required: true, index: true },
  name: { type: String, required: true, trim: true },
  description: { type: String, trim: true },
  status: { type: String, enum: ['ACTIVE', 'INACTIVE'], default: 'ACTIVE', index: true }
}, { timestamps: true });

ConditionSchema.index({ owner_id: 1, type: 1, name: 1 }, { unique: true });

module.exports = define('Condition', ConditionSchema);
