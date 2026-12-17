const { clinicAdminRoles } = require('../utils/clinicAdminRoles');
const { readAccessMatrix } = require('../utils/accessMatrix');
const mongoose = require('mongoose');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const mongoSanitize = require('express-mongo-sanitize');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const validatePassword = require('../utils/validatePassword');
const logger = require('../utils/logger');
const { adminAuthResponse, safeAdmin } = require('../utils/adminAuthResponse');
const { isValidAssetUrl, readUserProfileFields } = require('../utils/userProfileFields');
const { newTrial } = require('../utils/trial');
const generateToken = require('../utils/generateToken');

const { normalizeAdminPhone, adminPhoneFilter } = require('../utils/adminPhone');

const discardAdminUploads = async (files) => {
  const uploaded = [...(files?.profilePic || []), ...(files?.clinicLogo || [])];
  await Promise.allSettled(uploaded.map((file) => file?.path && fs.promises.unlink(file.path)));
};

const getOwnedAdmin = (user, id) => {
  if (!mongoose.isValidObjectId(id) || String(user._id) !== String(id)) return null;
  return User.findOne({ _id: id, role: { $in: clinicAdminRoles } });
};
const getClinic = (admin) => Clinic.findOne({ ownerUserId: admin._id });

exports.register = async (req, res) => {
  try {
    const firstName = typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '';
    const lastName = typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '';
    const clinicName = typeof req.body.clinicName === 'string' ? req.body.clinicName.trim() : '';
    const phone = normalizeAdminPhone(req.body.phone);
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
    if (await User.exists(adminPhoneFilter(phone))) return res.status(409).json({ success: false, message: 'Phone number already registered' });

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
      password: await bcrypt.hash(password, 12), role: 'ADMIN', profileRole: 'Owner and Doctor', ...newTrial(email, phone),
      isDoctorListVisible: true, isActive: true
    });
    user.clinicId = user._id;
    const token = generateToken(user);

    await user.save();
    logger.info(`Admin registered: ${user._id}`);
    return res.status(201).json(adminAuthResponse({
      user,
      token,
      message: 'Admin registered successfully.'
    }));
  } catch (error) {
    if (error.code === 11000) {
      if (error.keyPattern?.trialKeys) {
        return res.status(409).json({ success: false, message: 'Email or phone already registered' });
      }
      const message = error.keyPattern?.email ? 'Email already exists' : 'Phone number already registered';
      return res.status(409).json({ success: false, message });
    }
    logger.error('Admin Registration Error', { error: error.message, stack: error.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.getProfile = async (req, res) => {
  try {
    const admin = await User.findOne({ _id: req.user._id, role: { $in: clinicAdminRoles } });
    if (!admin) return res.status(404).json({ success: false, message: 'Admin not found' });
    return res.json({ success: true, data: safeAdmin(admin, await getClinic(admin)) });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to get admin profile' });
  }
};

exports.getById = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid admin ID' });
    const admin = await getOwnedAdmin(req.user, req.params.id);
    if (!admin) return res.status(404).json({ success: false, message: 'Admin not found' });
    return res.json({ success: true, data: safeAdmin(admin, await getClinic(admin)) });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to get admin profile' });
  }
};

exports.update = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      await discardAdminUploads(req.files);
      return res.status(400).json({ success: false, message: 'Invalid admin ID' });
    }
    if (req.body && mongoSanitize.has(req.body)) {
      await discardAdminUploads(req.files);
      return res.status(400).json({ success: false, message: 'Invalid request keys' });
    }
    const admin = await getOwnedAdmin(req.user, req.params.id);
    if (!admin) {
      await discardAdminUploads(req.files);
      return res.status(404).json({ success: false, message: 'Admin not found' });
    }
    const clinic = await getClinic(admin);

    const access = readAccessMatrix(req);
    if (access.status) {
      await discardAdminUploads(req.files);
      return res.status(access.status).json({ success: false, message: access.message });
    }

    let profileUpdates;
    try {
      profileUpdates = readUserProfileFields(req.body);
    } catch (error) {
      await discardAdminUploads(req.files);
      return res.status(400).json({ success: false, message: error.message });
    }
    if (access.value) profileUpdates.accessMatrix = access.value;
    const adminFields = ['phone', 'email', 'profilePic', 'documents'];
    const clinicFields = ['clinicName', 'clinicLogo', 'address', 'pincode'];
    const hasUploadedAssets = Boolean(req.files?.profilePic?.length || req.files?.clinicLogo?.length);
    if (![...adminFields, ...clinicFields].some((field) => Object.hasOwn(req.body, field)) && !hasUploadedAssets && !Object.keys(profileUpdates).length) {
      await discardAdminUploads(req.files);
      return res.status(400).json({ success: false, message: 'No editable admin profile fields provided' });
    }
    admin.set(profileUpdates);
    if (Object.hasOwn(req.body, 'phone')) {
      const phone = normalizeAdminPhone(req.body.phone);
      if (!phone) {
        await discardAdminUploads(req.files);
        return res.status(400).json({ success: false, message: 'phone must contain 10 digits' });
      }
      if (await User.exists({ _id: { $ne: admin._id }, ...adminPhoneFilter(phone) })) {
        await discardAdminUploads(req.files);
        return res.status(409).json({ success: false, message: 'Phone number already registered' });
      }
      admin.phone = phone;
    }
    if (Object.hasOwn(req.body, 'email')) {
      const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        await discardAdminUploads(req.files);
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }
      if (await User.exists({ email, _id: { $ne: admin._id } })) {
        await discardAdminUploads(req.files);
        return res.status(409).json({ success: false, message: 'Email already exists' });
      }
      admin.email = email;
    }
    for (const field of ['profilePic', 'clinicLogo']) {
      const uploadedFile = req.files?.[field]?.[0];
      if (!Object.hasOwn(req.body, field) && !uploadedFile) continue;
      const baseUrl = (process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      const value = uploadedFile
        ? `${baseUrl}/uploads/admin/${uploadedFile.filename}`
        : req.body[field];
      if (value !== null && value !== '' && !isValidAssetUrl(value)) {
        await discardAdminUploads(req.files);
        return res.status(400).json({ success: false, message: `${field} must be a valid HTTP or HTTPS URL` });
      }
      if (field === 'profilePic') admin.profilePic = value || undefined;
      else admin.clinicLogo = value || undefined;
    }
    if (Object.hasOwn(req.body, 'documents')) {
      let documents = req.body.documents;
      if (typeof documents === 'string') {
        try { documents = JSON.parse(documents); } catch { documents = null; }
      }
      if (!Array.isArray(documents) || documents.some((doc) => !doc || typeof doc.name !== 'string' || !doc.name.trim() || typeof doc.url !== 'string' || !isValidAssetUrl(doc.url) || (doc.docId !== undefined && typeof doc.docId !== 'string'))) {
        await discardAdminUploads(req.files);
        return res.status(400).json({ success: false, message: 'documents must be an array of {docId, name, url} with valid URLs' });
      }
      admin.documents = documents.map((doc) => ({ docId: doc.docId?.trim() || undefined, name: doc.name.trim(), url: doc.url }));
    }
    if (Object.hasOwn(req.body, 'clinicName')) {
      if (typeof req.body.clinicName !== 'string' || !req.body.clinicName.trim()) {
        await discardAdminUploads(req.files);
        return res.status(400).json({ success: false, message: 'clinicName cannot be empty' });
      }
      admin.clinicName = req.body.clinicName.trim();
    }
    if (Object.hasOwn(req.body, 'address')) {
      if (typeof req.body.address !== 'string') {
        await discardAdminUploads(req.files);
        return res.status(400).json({ success: false, message: 'address must be a string' });
      }
      admin.address = req.body.address.trim();
    }
    if (Object.hasOwn(req.body, 'pincode')) {
      if (typeof req.body.pincode !== 'string') {
        await discardAdminUploads(req.files);
        return res.status(400).json({ success: false, message: 'pincode must be a string' });
      }
      admin.pincode = req.body.pincode.trim();
    }
    if ('firstName' in profileUpdates || 'lastName' in profileUpdates) {
      admin.staffname = [admin.firstName, admin.lastName].filter(Boolean).join(' ');
    }
    await admin.save();
    return res.json({ success: true, message: 'Admin profile updated successfully.', data: safeAdmin(admin, clinic) });
  } catch (error) {
    await discardAdminUploads(req.files);
    if (error.code === 11000) {
      const message = error.keyPattern?.email ? 'Email already exists' : 'Phone number already registered';
      return res.status(409).json({ success: false, message });
    }
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ success: false, message: error.message });
    }
    logger.error('Admin Profile Update Error', { error: error.message, stack: error.stack });
    return res.status(500).json({ success: false, message: 'Unable to update admin profile' });
  }
};

exports.remove = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid admin ID' });
    const admin = await getOwnedAdmin(req.user, req.params.id);
    if (!admin) return res.status(404).json({ success: false, message: 'Admin not found' });
    admin.isActive = false;
    admin.isDeleted = true;
    admin.deletedAt = new Date();
    admin.tokenVersion = (admin.tokenVersion || 0) + 1;
    await admin.save();
    const clinic = await getClinic(admin);
    if (clinic) { clinic.isActive = false; await clinic.save(); }
    return res.json({ success: true, message: 'Admin account deactivated successfully.', data: { adminId: String(admin._id), status: 'inactive', isDeleted: true, deactivatedAt: admin.deletedAt } });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to deactivate admin account' });
  }
};
