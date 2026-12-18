const { clinicFounderRoles } = require('../utils/clinicFounderRoles');
const { readAccessMatrix } = require('../utils/accessMatrix');
const { validId } = require('../db/id');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const unsafeKeys = require('../utils/unsafeKeys');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const validatePassword = require('../utils/validatePassword');
const logger = require('../utils/logger');
const { founderAuthResponse, safeFounder } = require('../utils/founderAuthResponse');
const { isValidAssetUrl, readUserProfileFields } = require('../utils/userProfileFields');
const { newTrial } = require('../utils/trial');
const generateToken = require('../utils/generateToken');

const { normalizeFounderPhone, founderPhoneFilter } = require('../utils/founderPhone');

const discardFounderUploads = async (files) => {
  const uploaded = [...(files?.profilePic || []), ...(files?.clinicLogo || [])];
  await Promise.allSettled(uploaded.map((file) => file?.path && fs.promises.unlink(file.path)));
};

const getOwnedFounder = (user, id) => {
  if (!validId(id) || String(user._id) !== String(id)) return null;
  return User.findOne({ _id: id, role: { IN: clinicFounderRoles } });
};
const getClinic = (founder) => Clinic.findOne({ ownerUserId: founder._id });

exports.register = async (req, res) => {
  try {
    const role = req.body.role ?? 'Owner and Doctor';
    if(!clinicFounderRoles.includes(role)) return res.status(400).json({success:false,message:'Invalid founder role'});
    const firstName = typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '';
    const lastName = typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '';
    const clinicName = typeof req.body.clinicName === 'string' ? req.body.clinicName.trim() : '';
    const phone = normalizeFounderPhone(req.body.phone);
    const { email: rawEmail, password, confirmPassword } = req.body;

    if (!firstName || !lastName || !phone || !clinicName || typeof password !== 'string' || !password || typeof confirmPassword !== 'string' || !confirmPassword) {
      return res.status(400).json({ success: false, message: 'firstName, lastName, 10-digit phone, clinicName, password and confirmPassword are required' });
    }
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!email) return res.status(400).json({ success: false, message: 'Email is required' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }
    if (password !== confirmPassword) return res.status(400).json({ success: false, message: 'Password and confirmPassword must match' });
    if (!validatePassword(password)) return res.status(400).json({ success: false, message: 'Password must be 8+ characters with uppercase, lowercase, number and special character' });
    if (await User.exists(founderPhoneFilter(phone))) return res.status(409).json({ success: false, message: 'Phone number already registered' });

    if (await User.exists({ email })) {
      return res.status(409).json({ success: false, message: 'Email already exists' });
    }

    const clinicDetails = {};
    for (const field of ['address', 'phone2', 'pincode', 'registrationNumber']) {
      const value = req.body[field];
      if (value === undefined) continue;
      if (typeof value !== 'string') {
        return res.status(400).json({ success: false, message: `${field} must be a string` });
      }
      const trimmed = value.trim();
      if (trimmed) clinicDetails[field] = trimmed;
    }

    const user = new User({
      ...clinicDetails,
      firstName, lastName, staffname: `${firstName} ${lastName}`, phone, clinicName, email,
      password: await bcrypt.hash(password, 12), role, ...newTrial(email, phone),
      isDoctorListVisible: true, isActive: true
    });
    user.owner_id = user._id;
    const token = generateToken(user);

    const clinic=await require('../db/mysql').transaction(async()=>{
      await user.save();
      return Clinic.create({ownerUserId:user._id,name:clinicName,email,phone,plan:user.plan,planActivatedAt:user.planActivatedAt,planExpiresAt:user.planExpiresAt});
    });
    logger.info(`Founder registered: ${user._id}`);
    return res.status(201).json(founderAuthResponse({
      user,
      clinic,
      token,
      message: 'Founder registered successfully.'
    }));
  } catch (error) {
    if (error.code === 11000) {
      if (error.keyPattern?.trialKeys) {
        return res.status(409).json({ success: false, message: 'Email or phone already registered' });
      }
      const message = error.keyPattern?.email ? 'Email already exists' : 'Phone number already registered';
      return res.status(409).json({ success: false, message });
    }
    logger.error('Founder Registration Error', { error: error.message, stack: error.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.getProfile = async (req, res) => {
  try {
    const founder = await User.findOne({ _id: req.user._id, role: { IN: clinicFounderRoles } });
    if (!founder) return res.status(404).json({ success: false, message: 'Founder not found' });
    return res.json({ success: true, data: safeFounder(founder, await getClinic(founder)) });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to get founder profile' });
  }
};

exports.getById = async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid founder ID' });
    const founder = await getOwnedFounder(req.user, req.params.id);
    if (!founder) return res.status(404).json({ success: false, message: 'Founder not found' });
    return res.json({ success: true, data: safeFounder(founder, await getClinic(founder)) });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to get founder profile' });
  }
};

exports.update = async (req, res) => {
  try {
    if (!validId(req.params.id)) {
      await discardFounderUploads(req.files);
      return res.status(400).json({ success: false, message: 'Invalid founder ID' });
    }
    if (req.body && unsafeKeys(req.body)) {
      await discardFounderUploads(req.files);
      return res.status(400).json({ success: false, message: 'Invalid request keys' });
    }
    const founder = await getOwnedFounder(req.user, req.params.id);
    if (!founder) {
      await discardFounderUploads(req.files);
      return res.status(404).json({ success: false, message: 'Founder not found' });
    }
    const clinic = await getClinic(founder);

    const access = readAccessMatrix(req);
    if (access.status) {
      await discardFounderUploads(req.files);
      return res.status(access.status).json({ success: false, message: access.message });
    }

    let profileUpdates;
    try {
      profileUpdates = readUserProfileFields(req.body);
    } catch (error) {
      await discardFounderUploads(req.files);
      return res.status(400).json({ success: false, message: error.message });
    }
    if (access.value) profileUpdates.accessMatrix = access.value;
    const founderFields = ['phone', 'email', 'profilePic', 'documents'];
    const clinicFields = ['clinicName', 'clinicLogo', 'address', 'pincode'];
    const hasUploadedAssets = Boolean(req.files?.profilePic?.length || req.files?.clinicLogo?.length);
    if (![...founderFields, ...clinicFields].some((field) => Object.hasOwn(req.body, field)) && !hasUploadedAssets && !Object.keys(profileUpdates).length) {
      await discardFounderUploads(req.files);
      return res.status(400).json({ success: false, message: 'No editable founder profile fields provided' });
    }
    founder.set(profileUpdates);
    if (Object.hasOwn(req.body, 'phone')) {
      const phone = normalizeFounderPhone(req.body.phone);
      if (!phone) {
        await discardFounderUploads(req.files);
        return res.status(400).json({ success: false, message: 'phone must contain 10 digits' });
      }
      if (await User.exists({ _id: { NE: founder._id }, ...founderPhoneFilter(phone) })) {
        await discardFounderUploads(req.files);
        return res.status(409).json({ success: false, message: 'Phone number already registered' });
      }
      founder.phone = phone;
    }
    if (Object.hasOwn(req.body, 'email')) {
      const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        await discardFounderUploads(req.files);
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }
      if (await User.exists({ email, _id: { NE: founder._id } })) {
        await discardFounderUploads(req.files);
        return res.status(409).json({ success: false, message: 'Email already exists' });
      }
      founder.email = email;
    }
    for (const field of ['profilePic', 'clinicLogo']) {
      const uploadedFile = req.files?.[field]?.[0];
      if (!Object.hasOwn(req.body, field) && !uploadedFile) continue;
      const baseUrl = (process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      const value = uploadedFile
        ? `${baseUrl}/uploads/founder/${uploadedFile.filename}`
        : req.body[field];
      if (value !== null && value !== '' && !isValidAssetUrl(value)) {
        await discardFounderUploads(req.files);
        return res.status(400).json({ success: false, message: `${field} must be a valid HTTP or HTTPS URL` });
      }
      if (field === 'profilePic') founder.profilePic = value || undefined;
      else founder.clinicLogo = value || undefined;
    }
    if (Object.hasOwn(req.body, 'documents')) {
      let documents = req.body.documents;
      if (typeof documents === 'string') {
        try { documents = JSON.parse(documents); } catch { documents = null; }
      }
      if (!Array.isArray(documents) || documents.some((doc) => !doc || typeof doc.name !== 'string' || !doc.name.trim() || typeof doc.url !== 'string' || !isValidAssetUrl(doc.url) || (doc.docId !== undefined && typeof doc.docId !== 'string'))) {
        await discardFounderUploads(req.files);
        return res.status(400).json({ success: false, message: 'documents must be an array of {docId, name, url} with valid URLs' });
      }
      founder.documents = documents.map((doc) => ({ docId: doc.docId?.trim() || undefined, name: doc.name.trim(), url: doc.url }));
    }
    if (Object.hasOwn(req.body, 'clinicName')) {
      if (typeof req.body.clinicName !== 'string' || !req.body.clinicName.trim()) {
        await discardFounderUploads(req.files);
        return res.status(400).json({ success: false, message: 'clinicName cannot be empty' });
      }
      founder.clinicName = req.body.clinicName.trim();
    }
    if (Object.hasOwn(req.body, 'address')) {
      if (typeof req.body.address !== 'string') {
        await discardFounderUploads(req.files);
        return res.status(400).json({ success: false, message: 'address must be a string' });
      }
      founder.address = req.body.address.trim();
    }
    if (Object.hasOwn(req.body, 'pincode')) {
      if (typeof req.body.pincode !== 'string') {
        await discardFounderUploads(req.files);
        return res.status(400).json({ success: false, message: 'pincode must be a string' });
      }
      founder.pincode = req.body.pincode.trim();
    }
    if ('firstName' in profileUpdates || 'lastName' in profileUpdates) {
      founder.staffname = [founder.firstName, founder.lastName].filter(Boolean).join(' ');
    }
    await founder.save();
    return res.json({ success: true, message: 'Founder profile updated successfully.', data: safeFounder(founder, clinic) });
  } catch (error) {
    await discardFounderUploads(req.files);
    if (error.code === 11000) {
      const message = error.keyPattern?.email ? 'Email already exists' : 'Phone number already registered';
      return res.status(409).json({ success: false, message });
    }
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ success: false, message: error.message });
    }
    logger.error('Founder Profile Update Error', { error: error.message, stack: error.stack });
    return res.status(500).json({ success: false, message: 'Unable to update founder profile' });
  }
};

exports.remove = async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid founder ID' });
    const founder = await getOwnedFounder(req.user, req.params.id);
    if (!founder) return res.status(404).json({ success: false, message: 'Founder not found' });
    founder.isActive = false;
    founder.isDeleted = true;
    founder.deletedAt = new Date();
    founder.tokenVersion = (founder.tokenVersion || 0) + 1;
    await founder.save();
    const clinic = await getClinic(founder);
    if (clinic) { clinic.isActive = false; await clinic.save(); }
    return res.json({ success: true, message: 'Founder account deactivated successfully.', data: { founderId: String(founder._id), status: 'inactive', isDeleted: true, deactivatedAt: founder.deletedAt } });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to deactivate founder account' });
  }
};
