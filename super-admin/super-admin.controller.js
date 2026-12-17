const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const SuperAdmin = require('./models/SuperAdmin');
const User = require('../models/User');
const Plan = require('../models/Plan');
const TreatmentType = require('../models/TreatmentType');
const { Country, State, City } = require('./models/LocationMaster');
const LabMaster = require('./models/LabMaster');
const XLSX = require('xlsx');
const validatePassword = require('../utils/validatePassword');
const logger = require('../utils/logger');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CLINIC_PLANS = ['FREE', 'SILVER', 'GOLD', 'BRONZE', 'PLATINUM'];
const pickFields = (body, allowed) => Object.fromEntries(
  allowed.filter((field) => Object.hasOwn(body, field)).map((field) => [field, body[field]])
);
const readPlanPayload = (body, creating = false) => {
  const payload = pickFields(body, ['name', 'price', 'description', 'features', 'durationMonths', 'staffAllowed']);
  if (creating || Object.hasOwn(payload, 'name')) {
    if (typeof payload.name !== 'string' || !payload.name.trim()) return { error: 'name is required' };
    payload.name = payload.name.trim().toUpperCase();
  }
  if (Object.hasOwn(payload, 'description') && typeof payload.description !== 'string') {
    return { error: 'description must be a string' };
  }
  if (Object.hasOwn(payload, 'features') && (!Array.isArray(payload.features) || payload.features.some((f) => typeof f !== 'string'))) {
    return { error: 'features must be an array of strings' };
  }
  if (Object.hasOwn(payload, 'staffAllowed') && typeof payload.staffAllowed !== 'boolean') {
    return { error: 'staffAllowed must be a boolean' };
  }
  if (Object.hasOwn(payload, 'price') && (typeof payload.price !== 'number' || !Number.isInteger(payload.price) || payload.price < 0)) {
    return { error: 'Plan price must be a non-negative whole number' };
  }
  if (Object.hasOwn(payload, 'durationMonths') && (typeof payload.durationMonths !== 'number' || !Number.isInteger(payload.durationMonths) || payload.durationMonths < 1 || payload.durationMonths > 36)) {
    return { error: 'Plan duration must be a whole number between 1 and 36' };
  }
  return { payload };
};

const sendError = (res, error) => {
  if (error.code === 11000) return res.status(409).json({ success: false, message: 'A record with these details already exists' });
  if (error.name === 'ValidationError' || error.name === 'CastError') return res.status(400).json({ success: false, message: error.message });
  logger.error('Super Admin Error', { error: error.message, stack: error.stack });
  return res.status(500).json({ success: false, message: 'Internal server error' });
};
const safeUser = (user) => {
  const result = user.toObject ? user.toObject() : user;
  delete result.password;
  delete result.resetPasswordToken;
  delete result.resetPasswordExpire;
  return result;
};

exports.register = async (req, res) => {
  const key = process.env.SUPER_ADMIN_REGISTRATION_KEY;
  if (!key || key.length < 32 || req.get('x-registration-key') !== key) {
    return res.status(403).json({ success: false, message: 'Super admin registration is closed' });
  }
  try {
    const { name, password } = req.body;
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (typeof name !== 'string' || !name.trim() || !email || typeof password !== 'string' || !password) {
      return res.status(400).json({ success: false, message: 'name, email and password are required' });
    }
    if (!EMAIL_REGEX.test(email)) return res.status(400).json({ success: false, message: 'Invalid email format' });
    if (!validatePassword(password)) return res.status(400).json({ success: false, message: 'Password must be 8+ characters with uppercase, lowercase, number and special character' });
    const admin = await SuperAdmin.create({ name: name.trim(), email, password: await bcrypt.hash(password, 12) });
    return res.status(201).json({ success: true, message: 'Super admin registered', data: { _id: admin._id, name: admin.name, email: admin.email } });
  } catch (error) { return sendError(res, error); }
};

exports.login = async (req, res) => {
  try {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!email || !password) return res.status(400).json({ success: false, message: 'email and password are required' });
    const admin = await SuperAdmin.findOne({ email }).select('+password');
    if (!admin || !(await bcrypt.compare(password, admin.password))) return res.status(401).json({ success: false, message: 'Invalid email or password' });
    if (!admin.isActive) return res.status(403).json({ success: false, message: 'Account is deactivated' });
    const token = jwt.sign({ userId: admin._id, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '1d' });
    return res.json({ success: true, message: 'Login successful', token, user: { _id: admin._id, name: admin.name, email: admin.email, role: 'SUPER_ADMIN' } });
  } catch (error) { return sendError(res, error); }
};

// Clinics are represented by ADMIN users in the existing application.
exports.listClinics = async (req, res) => {
  try {
    const clinics = await User.find({ role: 'ADMIN' }).select('-password -resetPasswordToken -resetPasswordExpire').sort({ createdAt: -1 });
    return res.json({ success: true, data: clinics });
  } catch (error) { return sendError(res, error); }
};
exports.createClinic = async (req, res) => {
  try {
    const { clinicName, phone, plan = 'GOLD', password } = req.body;
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (typeof clinicName !== 'string' || !clinicName.trim() || !email || typeof password !== 'string' || !password) {
      return res.status(400).json({ success: false, message: 'clinicName, email and password are required' });
    }
    if (!EMAIL_REGEX.test(email)) return res.status(400).json({ success: false, message: 'Invalid email format' });
    if (phone !== undefined && typeof phone !== 'string') return res.status(400).json({ success: false, message: 'phone must be a string' });
    if (typeof plan !== 'string' || !CLINIC_PLANS.includes(plan.trim().toUpperCase())) {
      return res.status(400).json({ success: false, message: 'Invalid plan' });
    }
    if (!validatePassword(password)) return res.status(400).json({ success: false, message: 'Password must be 8+ characters with uppercase, lowercase, number and special character' });
    const clinic = await User.create({
      clinicName: clinicName.trim(),
      email,
      ...(phone !== undefined && { phone: phone.trim() }),
      plan: plan.trim().toUpperCase(),
      role: 'ADMIN',
      password: await bcrypt.hash(password, 12)
    });
    return res.status(201).json({ success: true, message: 'Clinic created successfully', data: safeUser(clinic) });
  } catch (error) { return sendError(res, error); }
};
exports.updateClinic = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid clinic id' });
    const update = pickFields(req.body, ['clinicName', 'phone', 'email', 'plan', 'isActive']);
    if (!Object.keys(update).length) return res.status(400).json({ success: false, message: 'No updatable clinic fields provided' });
    for (const field of ['clinicName', 'phone', 'email', 'plan']) {
      if (Object.hasOwn(update, field) && typeof update[field] !== 'string') {
        return res.status(400).json({ success: false, message: `${field} must be a string` });
      }
    }
    if (Object.hasOwn(update, 'clinicName')) {
      update.clinicName = update.clinicName.trim();
      if (!update.clinicName) return res.status(400).json({ success: false, message: 'clinicName cannot be empty' });
    }
    if (Object.hasOwn(update, 'email')) {
      update.email = update.email.trim().toLowerCase();
      if (!EMAIL_REGEX.test(update.email)) return res.status(400).json({ success: false, message: 'Invalid email format' });
    }
    if (Object.hasOwn(update, 'plan')) {
      update.plan = update.plan.trim().toUpperCase();
      if (!CLINIC_PLANS.includes(update.plan)) return res.status(400).json({ success: false, message: 'Invalid plan' });
    }
    if (Object.hasOwn(update, 'isActive') && typeof update.isActive !== 'boolean') {
      return res.status(400).json({ success: false, message: 'isActive must be a boolean' });
    }
    const filter = { _id: req.params.id, role: 'ADMIN' };
    const saveClinic = (where, changes) => User.findOneAndUpdate(where, changes, {
      returnDocument: 'after', runValidators: true
    }).select('-password -resetPasswordToken -resetPasswordExpire');
    let clinic;
    if (update.plan) {
      // Clear only trial dates. Existing paid memberships retain their billing dates.
      clinic = await saveClinic({ ...filter, trialState: { $in: ['ACTIVE', 'EXPIRED'] } }, {
        $set: { ...update, planActivatedAt: new Date() },
        $unset: { trialState: 1, planExpiresAt: 1 }
      });
    }
    if (!clinic) clinic = await saveClinic(filter, update);
    if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
    return res.json({ success: true, message: 'Clinic updated successfully', data: clinic });
  } catch (error) { return sendError(res, error); }
};
exports.deleteClinic = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid clinic id' });
    const clinic = await User.findOneAndUpdate({ _id: req.params.id, role: 'ADMIN' }, { $set: { isActive: false }, $inc: { tokenVersion: 1 } }, { returnDocument: 'after' }).select('-password -resetPasswordToken -resetPasswordExpire');
    if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
    return res.json({ success: true, message: 'Clinic deactivated successfully', data: clinic });
  } catch (error) { return sendError(res, error); }
};

exports.listMemberships = async (req, res) => {
  try { return res.json({ success: true, data: await Plan.find().sort({ createdAt: -1 }) }); }
  catch (error) { return sendError(res, error); }
};
exports.createMembership = async (req, res) => {
  try {
    const { payload, error } = readPlanPayload(req.body, true);
    if (error) return res.status(400).json({ success: false, message: error });
    return res.status(201).json({ success: true, message: 'Membership created successfully', data: await Plan.create(payload) });
  } catch (error) { return sendError(res, error); }
};
exports.updateMembership = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid membership id' });
    const { payload, error } = readPlanPayload(req.body, false);
    if (error) return res.status(400).json({ success: false, message: error });
    if (!Object.keys(payload).length) return res.status(400).json({ success: false, message: 'No updatable membership fields provided' });
    const plan = await Plan.findByIdAndUpdate(req.params.id, payload, { returnDocument: 'after', runValidators: true });
    if (!plan) return res.status(404).json({ success: false, message: 'Membership not found' });
    return res.json({ success: true, message: 'Membership updated successfully', data: plan });
  } catch (error) { return sendError(res, error); }
};
exports.deleteMembership = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid membership id' });
    const plan = await Plan.findByIdAndDelete(req.params.id);
    if (!plan) return res.status(404).json({ success: false, message: 'Membership not found' });
    return res.json({ success: true, message: 'Membership deleted successfully' });
  } catch (error) { return sendError(res, error); }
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
      filter.$or = [{ name: regex }, { code: regex }];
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

const resolveCountryId = async (value) => {
  const candidate = value && typeof value === 'object'
    ? value._id || value.id || value.value || value.name || value.label
    : value;
  if (candidate === undefined || candidate === null || candidate === '') return null;
  if (mongoose.isValidObjectId(candidate)) {
    const country = await Country.findOne({ _id: candidate, isActive: true }).select('_id');
    return country?._id || null;
  }
  if (typeof candidate !== 'string') return null;
  const nameOrCode = new RegExp(`^${escapeRegex(candidate.trim())}$`, 'i');
  const country = await Country.findOne({ isActive: true, $or: [{ name: nameOrCode }, { code: nameOrCode }] }).select('_id');
  return country?._id || null;
};

exports.listMaster = async (req, res) => {
  try {
    const Model = masters[req.params.type];
    if (!Model) return res.status(404).json({ success: false, message: 'Master not found' });
    let query = Model.find().sort({ name: 1 });
    if (req.params.type === 'states') query = query.populate('country', 'name code');
    if (req.params.type === 'cities') query = query.populate({ path: 'state', select: 'name country', populate: { path: 'country', select: 'name code' } });
    return res.json({ success: true, data: await query });
  } catch (error) { return sendError(res, error); }
};
const masterAllowed = {
  countries: ['name', 'code', 'isActive'],
  states: ['name', 'country', 'isActive'],
  cities: ['name', 'state', 'isActive']
};
exports.createMaster = async (req, res) => {
  try {
    const Model = masters[req.params.type];
    if (!Model) return res.status(404).json({ success: false, message: 'Master not found' });
    const payload = pickFields(req.body, masterAllowed[req.params.type]);
    if (typeof payload.name !== 'string' || !payload.name.trim()) {
      return res.status(400).json({ success: false, message: 'name is required' });
    }
    payload.name = payload.name.trim();
    if (Object.hasOwn(payload, 'code') && typeof payload.code !== 'string') {
      return res.status(400).json({ success: false, message: 'code must be a string' });
    }
    if (Object.hasOwn(payload, 'isActive') && typeof payload.isActive !== 'boolean') {
      return res.status(400).json({ success: false, message: 'isActive must be a boolean' });
    }
    if (req.params.type === 'states') {
      const countryId = await resolveCountryId(payload.country);
      if (!countryId) return res.status(400).json({ success: false, message: 'Choose a valid country from the country autocomplete' });
      payload.country = countryId;
    }
    if (req.params.type === 'cities') {
      if (!mongoose.isValidObjectId(payload.state) || !(await State.exists({ _id: payload.state, isActive: true }))) {
        return res.status(400).json({ success: false, message: 'Choose a valid active state' });
      }
    }
    const record = await Model.create(payload);
    if (req.params.type === 'states') await record.populate('country', 'name code');
    return res.status(201).json({ success: true, message: 'Record created successfully', data: record });
  } catch (error) { return sendError(res, error); }
};
exports.updateMaster = async (req, res) => {
  try {
    const Model = masters[req.params.type];
    if (!Model) return res.status(404).json({ success: false, message: 'Master not found' });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid record id' });
    const payload = pickFields(req.body, masterAllowed[req.params.type]);
    if (!Object.keys(payload).length) return res.status(400).json({ success: false, message: 'No updatable fields provided' });
    if (Object.hasOwn(payload, 'name')) {
      if (typeof payload.name !== 'string' || !payload.name.trim()) return res.status(400).json({ success: false, message: 'name cannot be empty' });
      payload.name = payload.name.trim();
    }
    if (Object.hasOwn(payload, 'code') && typeof payload.code !== 'string') {
      return res.status(400).json({ success: false, message: 'code must be a string' });
    }
    if (Object.hasOwn(payload, 'isActive') && typeof payload.isActive !== 'boolean') {
      return res.status(400).json({ success: false, message: 'isActive must be a boolean' });
    }
    if (req.params.type === 'states' && payload.country !== undefined) {
      const countryId = await resolveCountryId(payload.country);
      if (!countryId) return res.status(400).json({ success: false, message: 'Choose a valid country from the country autocomplete' });
      payload.country = countryId;
    }
    if (req.params.type === 'cities' && payload.state !== undefined) {
      if (!mongoose.isValidObjectId(payload.state) || !(await State.exists({ _id: payload.state, isActive: true }))) {
        return res.status(400).json({ success: false, message: 'Choose a valid active state' });
      }
    }
    let query = Model.findByIdAndUpdate(req.params.id, payload, { returnDocument: 'after', runValidators: true });
    if (req.params.type === 'states') query = query.populate('country', 'name code');
    const record = await query;
    if (!record) return res.status(404).json({ success: false, message: 'Record not found' });
    return res.json({ success: true, message: 'Record updated successfully', data: record });
  } catch (error) { return sendError(res, error); }
};
exports.deleteMaster = async (req, res) => {
  try {
    const Model = masters[req.params.type];
    if (!Model) return res.status(404).json({ success: false, message: 'Master not found' });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid record id' });
    if (req.params.type === 'countries' && await State.exists({ country: req.params.id })) return res.status(409).json({ success: false, message: 'Delete this country’s states before deleting the country' });
    if (req.params.type === 'states' && await City.exists({ state: req.params.id })) return res.status(409).json({ success: false, message: 'Delete this state’s cities before deleting the state' });
    const record = await Model.findByIdAndDelete(req.params.id);
    if (!record) return res.status(404).json({ success: false, message: 'Record not found' });
    return res.json({ success: true, message: 'Record deleted successfully' });
  } catch (error) { return sendError(res, error); }
};

const globalTreatmentQuery = (name) => ({ name, clinicId: null });
exports.listTreatments = async (req, res) => {
  try { return res.json({ success: true, data: await TreatmentType.find({ clinicId: null }).sort({ name: 1 }) }); }
  catch (error) { return sendError(res, error); }
};
exports.createTreatment = async (req, res) => {
  try {
    const { name, description, duration, price, status } = req.body;
    if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ success: false, message: 'name is required' });
    if (description !== undefined && typeof description !== 'string') return res.status(400).json({ success: false, message: 'description must be a string' });
    if (duration !== undefined && (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0)) return res.status(400).json({ success: false, message: 'duration must be a non-negative number' });
    if (price !== undefined && (typeof price !== 'number' || !Number.isFinite(price) || price < 0)) return res.status(400).json({ success: false, message: 'price must be a non-negative number' });
    if (status !== undefined && (typeof status !== 'string' || !['ACTIVE', 'INACTIVE'].includes(status))) return res.status(400).json({ success: false, message: 'Invalid status' });
    const data = await TreatmentType.create({ clinicId: null, name: name.trim(), description: description?.trim(), duration, price, status });
    return res.status(201).json({ success: true, message: 'Treatment master created successfully', data });
  } catch (error) { return sendError(res, error); }
};
exports.updateTreatment = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid treatment id' });
    const update = pickFields(req.body, ['name', 'description', 'duration', 'price', 'status']);
    if (!Object.keys(update).length) return res.status(400).json({ success: false, message: 'No updatable fields provided' });
    if (Object.hasOwn(update, 'name')) {
      if (typeof update.name !== 'string' || !update.name.trim()) return res.status(400).json({ success: false, message: 'name cannot be empty' });
      update.name = update.name.trim();
    }
    if (Object.hasOwn(update, 'description') && typeof update.description !== 'string') return res.status(400).json({ success: false, message: 'description must be a string' });
    if (Object.hasOwn(update, 'duration') && (typeof update.duration !== 'number' || !Number.isFinite(update.duration) || update.duration < 0)) return res.status(400).json({ success: false, message: 'duration must be a non-negative number' });
    if (Object.hasOwn(update, 'price') && (typeof update.price !== 'number' || !Number.isFinite(update.price) || update.price < 0)) return res.status(400).json({ success: false, message: 'price must be a non-negative number' });
    if (Object.hasOwn(update, 'status') && (typeof update.status !== 'string' || !['ACTIVE', 'INACTIVE'].includes(update.status))) return res.status(400).json({ success: false, message: 'Invalid status' });
    const data = await TreatmentType.findOneAndUpdate({ _id: req.params.id, clinicId: null }, update, { returnDocument: 'after', runValidators: true });
    if (!data) return res.status(404).json({ success: false, message: 'Treatment master not found' });
    return res.json({ success: true, message: 'Treatment master updated successfully', data });
  } catch (error) { return sendError(res, error); }
};
exports.deleteTreatment = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid treatment id' });
    const data = await TreatmentType.findOneAndDelete({ _id: req.params.id, clinicId: null });
    if (!data) return res.status(404).json({ success: false, message: 'Treatment master not found' });
    return res.json({ success: true, message: 'Treatment master deleted successfully' });
  } catch (error) { return sendError(res, error); }
};

const labAllowed = ['name', 'code', 'description', 'email', 'phone', 'address', 'isActive'];
exports.listLabs = async (req, res) => {
  try { return res.json({ success: true, data: await LabMaster.find().sort({ name: 1 }) }); }
  catch (error) { return sendError(res, error); }
};
exports.createLab = async (req, res) => {
  try {
    const payload = pickFields(req.body, labAllowed);
    if (typeof payload.name !== 'string' || !payload.name.trim()) return res.status(400).json({ success: false, message: 'name is required' });
    for (const field of ['name', 'code', 'description', 'email', 'phone', 'address']) {
      if (Object.hasOwn(payload, field) && typeof payload[field] !== 'string') return res.status(400).json({ success: false, message: `${field} must be a string` });
    }
    if (Object.hasOwn(payload, 'isActive') && typeof payload.isActive !== 'boolean') return res.status(400).json({ success: false, message: 'isActive must be a boolean' });
    return res.status(201).json({ success: true, message: 'Lab master created successfully', data: await LabMaster.create(payload) });
  } catch (error) { return sendError(res, error); }
};
exports.updateLab = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid lab id' });
    const update = pickFields(req.body, labAllowed);
    if (!Object.keys(update).length) return res.status(400).json({ success: false, message: 'No updatable fields provided' });
    if (Object.hasOwn(update, 'name') && (typeof update.name !== 'string' || !update.name.trim())) {
      return res.status(400).json({ success: false, message: 'name cannot be empty' });
    }
    for (const field of ['name', 'code', 'description', 'email', 'phone', 'address']) {
      if (Object.hasOwn(update, field) && typeof update[field] !== 'string') return res.status(400).json({ success: false, message: `${field} must be a string` });
    }
    if (Object.hasOwn(update, 'isActive') && typeof update.isActive !== 'boolean') return res.status(400).json({ success: false, message: 'isActive must be a boolean' });
    const data = await LabMaster.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after', runValidators: true });
    if (!data) return res.status(404).json({ success: false, message: 'Lab master not found' });
    return res.json({ success: true, message: 'Lab master updated successfully', data });
  } catch (error) { return sendError(res, error); }
};
exports.deleteLab = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid lab id' });
    const data = await LabMaster.findByIdAndDelete(req.params.id);
    if (!data) return res.status(404).json({ success: false, message: 'Lab master not found' });
    return res.json({ success: true, message: 'Lab master deleted successfully' });
  } catch (error) { return sendError(res, error); }
};

const excelResources = {
  clinics: ['clinicName', 'email', 'password', 'phone', 'plan'],
  countries: ['name', 'code'],
  states: ['name', 'country'],
  cities: ['name', 'state', 'country'],
  memberships: ['name', 'price', 'durationMonths', 'staffAllowed', 'description', 'features'],
  treatments: ['name', 'description', 'duration', 'price', 'status'],
  labs: ['name', 'code', 'description', 'email', 'phone', 'address']
};
exports.downloadExcelTemplate = async (req, res) => {
  const fields = excelResources[req.params.resource];
  if (!fields) return res.status(404).json({ success: false, message: 'Unsupported Excel resource' });
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([fields]);
  XLSX.utils.book_append_sheet(workbook, sheet, req.params.resource);
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.resource}-template.xlsx"`);
  return res.send(buffer);
};

const normalizeExcelKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
const excelValue = (row, ...keys) => {
  const normalized = new Map(Object.entries(row).map(([key, value]) => [normalizeExcelKey(key), value]));
  for (const key of keys) {
    const value = normalized.get(normalizeExcelKey(key));
    if (value !== undefined && String(value).trim() !== '') return typeof value === 'string' ? value.trim() : value;
  }
  return undefined;
};
const boolValue = (value, fallback = false) => {
  if (value === undefined || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return ['true', 'yes', '1', 'allowed'].includes(String(value).trim().toLowerCase());
};
const findNamed = async (Model, name, extra = {}) => Model.findOne({ ...extra, name: new RegExp(`^${String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });

exports.importExcel = async (req, res) => {
  try {
    const { resource } = req.params;
    if (!excelResources[resource]) return res.status(404).json({ success: false, message: 'Unsupported Excel resource' });
    if (!req.file || !/\.(xlsx|xls)$/i.test(req.file.originalname || '')) {
      return res.status(400).json({ success: false, message: 'Attach an .xlsx or .xls file in the file field' });
    }
    let workbook;
    try {
      workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    } catch {
      return res.status(400).json({ success: false, message: 'Unable to read the Excel workbook' });
    }
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) return res.status(400).json({ success: false, message: 'Workbook has no worksheet' });
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
    if (!rows.length) return res.status(400).json({ success: false, message: 'Worksheet contains no data rows' });
    if (rows.length > 5000) return res.status(400).json({ success: false, message: 'A maximum of 5000 rows can be imported at once' });

    const result = { resource, total: rows.length, created: 0, updated: 0, failed: 0, errors: [] };
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      try {
        const name = excelValue(row, 'name');
        let Model;
        let filter;
        let data;
        if (resource === 'clinics') {
          const clinicName = excelValue(row, 'clinicName', 'name');
          const email = excelValue(row, 'email')?.toLowerCase();
          const password = excelValue(row, 'password');
          if (!clinicName || !email) throw new Error('clinicName and email are required');
          if (!EMAIL_REGEX.test(email)) throw new Error('Invalid email format');
          if (password && !validatePassword(String(password))) throw new Error('password must be 8+ characters with uppercase, lowercase, number and special character');
          Model = User; filter = { email, role: 'ADMIN' };
          if (!password && !(await User.exists(filter))) throw new Error('password is required for a new clinic');
          data = { clinicName, email, phone: excelValue(row, 'phone'), plan: excelValue(row, 'plan') || 'GOLD', role: 'ADMIN' };
          if (password) data.password = await bcrypt.hash(String(password), 12);
        } else if (resource === 'countries') {
          if (!name) throw new Error('name is required');
          Model = Country; filter = { name };
          data = { name, code: excelValue(row, 'code')?.toUpperCase() };
        } else if (resource === 'states') {
          if (!name) throw new Error('name is required');
          const countryName = excelValue(row, 'country', 'countryName');
          if (!countryName) throw new Error('country is required (country name)');
          const country = await findNamed(Country, countryName);
          if (!country) throw new Error(`Country not found: ${countryName}`);
          Model = State; filter = { name, country: country._id }; data = { name, country: country._id };
        } else if (resource === 'cities') {
          if (!name) throw new Error('name is required');
          const stateName = excelValue(row, 'state', 'stateName');
          const countryName = excelValue(row, 'country', 'countryName');
          if (!stateName || !countryName) throw new Error('state and country are required');
          const country = await findNamed(Country, countryName);
          if (!country) throw new Error(`Country not found: ${countryName}`);
          const state = await findNamed(State, stateName, { country: country._id });
          if (!state) throw new Error(`State not found: ${stateName} (${countryName})`);
          Model = City; filter = { name, state: state._id }; data = { name, state: state._id };
        } else if (resource === 'memberships') {
          if (!name) throw new Error('name is required');
          const price = Number(excelValue(row, 'price'));
          if (!Number.isFinite(price) || price < 0) throw new Error('price must be a non-negative number');
          const durationValue = excelValue(row, 'durationMonths');
          const durationMonths = durationValue === undefined ? 1 : Number(durationValue);
          if (!Number.isInteger(durationMonths) || durationMonths < 1 || durationMonths > 36) throw new Error('durationMonths must be a whole number between 1 and 36');
          Model = Plan; filter = { name: name.toUpperCase() };
          const featureCell = excelValue(row, 'features');
          const features = Array.isArray(featureCell)
            ? featureCell
            : (featureCell ? String(featureCell).split(/[|;\n]/).map((feature) => feature.trim()).filter(Boolean) : []);
          data = {
            name: name.toUpperCase(),
            price,
            durationMonths,
            staffAllowed: boolValue(excelValue(row, 'staffAllowed')),
            description: excelValue(row, 'description') || '',
            features
          };
        } else if (resource === 'treatments') {
          if (!name) throw new Error('name is required');
          const priceValue = excelValue(row, 'price');
          const durationValue = excelValue(row, 'duration');
          const price = priceValue === undefined ? undefined : Number(priceValue);
          const duration = durationValue === undefined ? undefined : Number(durationValue);
          if (price !== undefined && (!Number.isFinite(price) || price < 0)) throw new Error('price must be a non-negative number');
          if (duration !== undefined && (!Number.isFinite(duration) || duration < 0)) throw new Error('duration must be a non-negative number');
          Model = TreatmentType; filter = globalTreatmentQuery(name);
          data = { clinicId: null, name, description: excelValue(row, 'description'), duration, price, status: excelValue(row, 'status') || 'ACTIVE' };
        } else {
          if (!name) throw new Error('name is required');
          Model = LabMaster; filter = { name };
          data = { name, code: excelValue(row, 'code')?.toUpperCase(), description: excelValue(row, 'description'), email: excelValue(row, 'email'), phone: excelValue(row, 'phone'), address: excelValue(row, 'address') };
        }
        const prior = await Model.findOne(filter).select('_id');
        await Model.updateOne(filter, { $set: data }, { upsert: true, runValidators: true, setDefaultsOnInsert: true });
        if (prior) result.updated += 1; else result.created += 1;
      } catch (error) {
        result.failed += 1;
        result.errors.push({ row: index + 2, message: error.message });
      }
    }
    return res.status(result.failed ? 207 : 200).json({ success: result.failed === 0, message: 'Excel import finished', data: result });
  } catch (error) { return sendError(res, error); }
};
