const { isClinicFounderRole } = require('../utils/clinicFounderRoles');
const { readAccessMatrix } = require('../utils/accessMatrix');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const { validId } = require('../db/id');
const { Country, State, City } = require('../models/LocationMaster');
const clinicApiResponse = require('../utils/clinicApiResponse');
const logger = require('../utils/logger');
const { isValidAssetUrl, readUserProfileFields } = require('../utils/userProfileFields');
const { normalizeFounderPhone, founderPhoneFilter } = require('../utils/founderPhone');

const editableFields = {
  Owner: ['clinicName', 'phone', 'email', 'address', 'address1', 'address2', 'address3', 'country', 'state', 'city', 'pincode'],
  'Owner and Doctor': ['clinicName', 'phone', 'email', 'address', 'address1', 'address2', 'address3', 'country', 'state', 'city', 'pincode', 'staffname', 'specialization'],
  Staff: ['staffname', 'phone', 'email'],
  Doctor: ['staffname', 'phone', 'email', 'specialization']
};

const hasLocationId = (body) => ['countryId', 'stateId', 'cityId'].some((field) => Object.hasOwn(body, field));

const parseLocationId = (body, field) => {
  if (!Object.hasOwn(body, field) || body[field] === null || body[field] === '') return null;
  if (typeof body[field] !== 'string' || !validId(body[field])) {
    throw new Error(`${field} must be a valid location autocomplete ID`);
  }
  return body[field];
};

const resolveLocationIds = async (body) => {
  const countryId = parseLocationId(body, 'countryId');
  const stateId = parseLocationId(body, 'stateId');
  const cityId = parseLocationId(body, 'cityId');

  const [selectedCountry, selectedState, selectedCity] = await Promise.all([
    countryId ? Country.findOne({ _id: countryId, isActive: true }).select('name') : null,
    stateId ? State.findOne({ _id: stateId, isActive: true }).select('name country') : null,
    cityId ? City.findOne({ _id: cityId, isActive: true }).select('name state') : null
  ]);
  if (countryId && !selectedCountry) throw new Error('Selected country was not found');
  if (stateId && !selectedState) throw new Error('Selected state was not found');
  if (cityId && !selectedCity) throw new Error('Selected city was not found');

  let resolvedState = selectedState;
  if (selectedCity) {
    const cityState = await State.findOne({ _id: selectedCity.state, isActive: true }).select('name country');
    if (!cityState) throw new Error('Selected city has no active state');
    if (resolvedState && String(resolvedState._id) !== String(cityState._id)) {
      throw new Error('Selected city does not belong to selected state');
    }
    resolvedState = cityState;
  }

  const resolvedCountryId = selectedCountry?._id || resolvedState?.country || null;
  if (selectedCountry && resolvedState && String(selectedCountry._id) !== String(resolvedState.country)) {
    throw new Error('Selected state does not belong to selected country');
  }
  const resolvedCountry = selectedCountry || (resolvedCountryId
    ? await Country.findOne({ _id: resolvedCountryId, isActive: true }).select('name')
    : null);
  if (resolvedCountryId && !resolvedCountry) throw new Error('Selected state has no active country');

  return {
    countryId: resolvedCountry?._id || null,
    country: resolvedCountry?.name || '',
    stateId: resolvedState?._id || null,
    state: resolvedState?.name || '',
    cityId: selectedCity?._id || null,
    city: selectedCity?.name || ''
  };
};

// Copy clinic profile values written by the previous Clinic-collection implementation
// into the User record created by registration. Profile reads and future writes then
// use the same record as registration.
const migrateLegacyClinicProfile = async (user) => {
  if (!isClinicFounderRole(user.role)) return;
  let legacyClinic = await Clinic.findOne({ ownerUserId: user._id });
  if (!legacyClinic) {
    const byEmail = await Clinic.findOne({ email: user.email });
    if (!byEmail?.ownerUserId || String(byEmail.ownerUserId) === String(user._id)) legacyClinic = byEmail;
  }
  if (!legacyClinic) return;

  let changed = false;
  if (!user.clinicName && legacyClinic.name) { user.clinicName = legacyClinic.name; changed = true; }
  if (!user.phone && legacyClinic.phone) { user.phone = legacyClinic.phone; changed = true; }
  if (!user.email && legacyClinic.email) { user.email = legacyClinic.email; changed = true; }

  const legacyAddress = legacyClinic.address || {};
  const addressValues = {
    address1: legacyAddress.address1 || legacyAddress.street,
    address2: legacyAddress.address2,
    address3: legacyAddress.address3,
    country: legacyAddress.country,
    state: legacyAddress.state,
    city: legacyAddress.city,
    pincode: legacyAddress.pincode || legacyAddress.zip
  };
  for (const [field, value] of Object.entries(addressValues)) {
    if (typeof value === 'string' && value.trim() && !user[field]) {
      user[field] = value.trim();
      changed = true;
    }
  }

  if (changed) await user.save();
};

exports.getCurrent = async (req, res) => {
  try {
    const isClinicFounder = isClinicFounderRole(req.user.role);
    const logoOwnerId = isClinicFounder ? req.user._id : req.owner_id;
    let clinicOwner = isClinicFounder ? req.user : await User.findById(logoOwnerId);
    if (isClinicFounder) await migrateLegacyClinicProfile(req.user);
    else if (clinicOwner) await migrateLegacyClinicProfile(clinicOwner);
    if (isClinicFounder) clinicOwner = req.user;
    const logoOwner = await User.findById(logoOwnerId).select('+logoContentType +logoContent');
    return res.json(clinicApiResponse({ user: req.user, clinicOwner, logoOwner, message: 'Profile loaded successfully' }));
  } catch (err) {
    logger.error('Get Profile Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.updateCurrent = async (req, res) => {
  try {
    const isClinicFounder = isClinicFounderRole(req.user.role);
    const { clinicLogo } = req.body;
    const hasDataUriLogo = typeof clinicLogo === 'string' && /^data:/i.test(clinicLogo.trim());
    if (isClinicFounder && (req.file || hasDataUriLogo)) {
      return res.status(410).json({ success: false, message: 'Founder media must be updated through PUT /api/founder/:id so only asset URLs are stored' });
    }
    if (!isClinicFounder && (req.file || (clinicLogo !== undefined && clinicLogo !== ''))) {
      return res.status(403).json({ success: false, message: 'Only clinic founders can update the clinic logo' });
    }

    const access = readAccessMatrix(req);
    if (access.status) return res.status(access.status).json({ success: false, message: access.message });

    const allowedFields = editableFields[req.user.role] || [];
    const updates = {};
    if (access.value) updates.accessMatrix = access.value;

    for (const field of allowedFields) {
      if (req.body[field] === undefined) continue;
      if (typeof req.body[field] !== 'string') {
        return res.status(400).json({ success: false, message: `${field} must be a string` });
      }
      updates[field] = req.body[field].trim();
    }

    if (isClinicFounder) {
      try {
        Object.assign(updates, readUserProfileFields(req.body));
      } catch (error) {
        return res.status(400).json({ success: false, message: error.message });
      }
      for (const field of ['profilePic', 'clinicLogo']) {
        if (!Object.hasOwn(req.body, field)) continue;
        const value = typeof req.body[field] === 'string' ? req.body[field].trim() : req.body[field];
        if (value !== null && value !== '' && !isValidAssetUrl(value)) {
          return res.status(400).json({ success: false, message: `${field} must be a valid HTTP or HTTPS URL` });
        }
        updates[field] = value || undefined;
      }
      if ('firstName' in updates || 'lastName' in updates) {
        updates.staffname = [updates.firstName ?? req.user.firstName, updates.lastName ?? req.user.lastName]
          .filter(Boolean).join(' ');
      }
    }

    if (isClinicFounder && updates.phone !== undefined) {
      const phone = normalizeFounderPhone(updates.phone);
      if (!phone) return res.status(400).json({ success: false, message: 'phone must contain 10 digits' });
      if (await User.exists({ ...founderPhoneFilter(phone), _id: { NE: req.user._id } })) {
        return res.status(409).json({ success: false, message: 'Phone number already registered' });
      }
      updates.phone = phone;
    }

    if (isClinicFounder && hasLocationId(req.body)) {
      try {
        Object.assign(updates, await resolveLocationIds(req.body));
      } catch (error) {
        return res.status(400).json({ success: false, message: error.message });
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, message: 'No editable profile fields provided' });
    }

    for (const field of ['email', 'clinicName', 'staffname']) {
      if (updates[field] !== undefined && !updates[field]) {
        return res.status(400).json({ success: false, message: `${field} cannot be empty` });
      }
    }

    if (updates.email) {
      updates.email = updates.email.toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updates.email)) {
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }

      const existingUser = await User.exists({
        email: updates.email,
        _id: { NE: req.user._id }
      });
      if (existingUser) {
        return res.status(409).json({ success: false, message: 'Email already exists' });
      }
    }

    if (isClinicFounder) await migrateLegacyClinicProfile(req.user);
    req.user.set(updates);
    await req.user.save();

    const logoOwnerId = isClinicFounder ? req.user._id : req.owner_id;
    let clinicOwner = isClinicFounder ? req.user : await User.findById(logoOwnerId);
    if (isClinicFounder) clinicOwner = req.user;
    const logoOwner = await User.findById(logoOwnerId).select('+logoContentType +logoContent');
    return res.json(clinicApiResponse({ user: req.user, clinicOwner, logoOwner, message: 'Profile updated successfully' }));
  } catch (err) {
    if (err.code === 11000 && err.keyPattern?.email) {
      return res.status(409).json({ success: false, message: 'Email already exists' });
    }
    if (err.code === 11000 && err.keyPattern?.phone) {
      return res.status(409).json({ success: false, message: 'Phone number already registered' });
    }
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    logger.error('Update Profile Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.deactivateCurrent = async (req, res) => {
  try {
    req.user.isActive = false;
    req.user.tokenVersion = (req.user.tokenVersion || 0) + 1;
    await req.user.save();

    return res.json({
      success: true,
      message: 'Profile deactivated successfully'
    });
  } catch (err) {
    logger.error('Deactivate Profile Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.updateLogo = async (req, res) => {
  return res.status(410).json({ success: false, message: 'Founder media must be updated through PUT /api/founder/:id' });
};

exports.getLogo = async (req, res) => {
  try {
    const isClinicFounder = isClinicFounderRole(req.user.role);
    const logoOwnerId = isClinicFounder ? req.user._id : req.owner_id;
    const founderUser = isClinicFounder ? req.user : await User.findById(logoOwnerId);
    if (founderUser) await migrateLegacyClinicProfile(founderUser);
    const user = await User.findById(logoOwnerId).select('+logoContentType +logoContent');
    if (!user?.logoContent) {
      return res.status(404).json({ success: false, message: 'Logo not found' });
    }

    res.set('Content-Type', user.logoContentType);
    res.set('Content-Length', user.logoContent.length);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.send(user.logoContent);
  } catch (err) {
    logger.error('Get Logo Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Unable to load logo' });
  }
};

exports.deleteLogo = async (req, res) => {
  try {
    await migrateLegacyClinicProfile(req.user);
    await User.updateOne(
      { _id: req.user._id },
      { CLEAR: { logoContentType: 1, logoContent: 1, logoUpdatedAt: 1 } }
    );
    return res.json({ success: true, message: 'Logo deleted successfully' });
  } catch (err) {
    logger.error('Delete Logo Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Unable to delete logo' });
  }
};
