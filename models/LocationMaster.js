const { Table, define, Id } = require('../db/model');

const countrySchema = new Table({
  name: { type: String, required: true, trim: true },
  code: { type: String, trim: true, uppercase: true, unique: true, sparse: true },
  isActive: { type: Boolean, default: true }
}, { timestamps: true });
countrySchema.index({ name: 1 }, { unique: true });

const stateSchema = new Table({
  name: { type: String, required: true, trim: true },
  country: { type: Id, ref: 'Country', required: true },
  isActive: { type: Boolean, default: true }
}, { timestamps: true });
stateSchema.index({ name: 1, country: 1 }, { unique: true });

const citySchema = new Table({
  name: { type: String, required: true, trim: true },
  state: { type: Id, ref: 'State', required: true },
  isActive: { type: Boolean, default: true }
}, { timestamps: true });
citySchema.index({ name: 1, state: 1 }, { unique: true });

module.exports = {
  Country: define('Country', countrySchema),
  State: define('State', stateSchema),
  City: define('City', citySchema)
};
