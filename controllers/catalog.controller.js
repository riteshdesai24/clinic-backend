const {Country,State,City}=require('../models/LocationMaster');
const logger=require('../utils/logger');
const sendError = (res, error) => {
  if (error.code === 11000) return res.status(409).json({ success: false, message: 'A record with these details already exists' });
  if (error.name === 'ValidationError' || error.name === 'CastError') return res.status(400).json({ success: false, message: error.message });
  logger.error('Super Founder Error', { error: error.message, stack: error.stack });
  return res.status(500).json({ success: false, message: 'Internal server error' });
};
const masters = { countries: Country, states: State, cities: City };
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

exports.autocompleteCountries = async (req, res) => {
  try {
    const term = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const requestedLimit = Number.parseInt(req.query.limit, 10) || 10;
    const limit = Math.min(Math.max(requestedLimit, 1), 20);
    const filter = { isActive: true };
    if (term) {
      const regex = new RegExp(escapeRegex(term), 'i');
      filter.OR = [{ name: regex }, { code: regex }];
    }
    const countries = await Country.find(filter).select('name code').sort({ name: 1 }).limit(limit).lean();
    const data = countries.map((country) => ({
      id: country._id,
      value: country._id,
      label: country.name,
      name: country.name,
      code: country.code
    }));
    return res.json({ success: true, count: data.length, data });
  } catch (error) { return sendError(res, error); }
};

exports.listMaster = async (req, res) => {
  try {
    const Model = masters[req.params.type];
    if (!Model) return res.status(404).json({ success: false, message: 'Master not found' });
    let query = Model.find().sort({ name: 1 });
    if (req.params.type === 'states') query = query.include('country', 'name code');
    if (req.params.type === 'cities') query = query.include({ path: 'state', select: 'name country', populate: { path: 'country', select: 'name code' } });
    return res.json({ success: true, data: await query });
  } catch (error) { return sendError(res, error); }
};
