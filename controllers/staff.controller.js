const { decodeDropdownCode } = require('../utils/dropdownCodes');
const { clinicAdminRoles } = require('../utils/clinicAdminRoles');
const { profileRoleFor, withProfileRole } = require('../utils/publicProfileRole');
const { readAccessMatrix } = require('../utils/accessMatrix');
const readTeamMemberFields = require('../utils/teamMemberFields');
const User = require('../models/User');
const removeRecordAttachments = require('../utils/removeRecordAttachments');
const mongoose = require('mongoose');
const logger = require('../utils/logger');
const { parseAutocompleteQuery } = require('../utils/autocomplete');

// ─── Helpers ──────────────────────────────────────────────────────────────────

const ALLOWED_ROLES = ['STAFF', 'DOCTOR'];
const teamInvitation = require('../utils/teamInvitation');

exports.createStaff = async (req, res) => {
  try {
    const access = readAccessMatrix(req);
    if (access.status) {
      return res.status(access.status).json({ success: false, message: access.message });
    }

    const { staffname, email, phone, role = 'STAFF', specialization } = req.body;

    if (typeof staffname !== 'string' || !staffname.trim() ||
        typeof email !== 'string' || !email.trim() ||
        typeof phone !== 'string' || !phone.trim()) {
      return res.status(400).json({
        success: false,
        message: 'staffname, email and phone are required'
      });
    }

    if (typeof role !== 'string' || !ALLOWED_ROLES.includes(role)) {
      return res.status(400).json({
        success: false,
        message: `Invalid role. Allowed roles: ${ALLOWED_ROLES.join(', ')}`
      });
    }

    if (role === 'DOCTOR' && (typeof specialization !== 'string' || !specialization.trim())) {
      return res.status(400).json({
        success: false,
        message: 'specialization is required for DOCTOR role'
      });
    }
    if (specialization !== undefined && typeof specialization !== 'string') {
      return res.status(400).json({ success: false, message: 'specialization must be a string' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }

    const exists = await User.findOne({ email: email.trim().toLowerCase() });
    if (exists) {
      return res.status(409).json({ success: false, message: 'Email already exists' });
    }

    // ✅ Admin is the logged-in user — use req.user._id
    const adminId = req.clinicId;
    const admin = await User.findOne({
      _id: adminId,
      role: { $in: clinicAdminRoles }
    }).select('clinicName email plan');

    if (!admin) {
      return res.status(404).json({ success: false, message: 'Clinic admin not found' });
    }

    if (admin.plan === 'BRONZE') {
      return res.status(403).json({
        success: false,
        message: 'Upgrade your plan to add staff or doctors'
      });
    }

    const invitation = await teamInvitation();

    // ✅ clinicId = admin's _id, stamped on every staff/doctor they create
    const newMember = await User.create({
      ...readTeamMemberFields(req.body),
      ...(access.value && { accessMatrix: access.value }),
      clinicId:  req.clinicId,
      staffname: staffname.trim(),
      email:     email.trim().toLowerCase(),
      phone:     phone.trim(),
      ...invitation.fields,
      role,
      ...(role === 'DOCTOR' && { specialization: specialization.trim() })
    });

    invitation.send(newMember.email, {
      name: newMember.staffname,
      clinicName: admin.clinicName,
      role: newMember.role
    }).catch((err) => {
      logger.error('Welcome notification failed', { memberId: newMember._id, error: err.message });
    });

    logger.info(`${role} created: ${newMember._id} for clinic: ${req.clinicId}`);

    const { password: _pw, resetPasswordToken, resetPasswordExpire, ...safeData } = withProfileRole(newMember);

    return res.status(201).json({
      success: true,
      message: `${role} created successfully. Password setup link sent via email.`,
      data: safeData
    });

  } catch (err) {
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    if (err.code === 11000 && err.keyPattern?.email) {
      return res.status(409).json({ success: false, message: 'Email already exists' });
    }
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: 'Duplicate member record' });
    }
    logger.error('Create Member Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── List Staff / Doctors ─────────────────────────────────────────────────────

exports.listStaff = async (req, res) => {
  try {
    const { cursor, limit = 10, search, sort = 'desc', role } = req.query;

    const pageLimit = Math.min(Math.max(parseInt(limit) || 10, 1), 100);

    // ✅ Filter by specific role if provided, otherwise return both
    const query = {
      clinicId: req.clinicId,
      role: role && ALLOWED_ROLES.includes(role)
        ? role
        : { $in: ALLOWED_ROLES }
    };

    const { term, regex } = parseAutocompleteQuery({ search });
    if (term) query.$or = ['staffname', 'email', 'phone', 'profileRole'].map(field => ({ [field]: regex }));

    if (cursor) {
      if (!mongoose.Types.ObjectId.isValid(cursor)) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }
      query._id = sort === 'asc'
        ? { $gt: new mongoose.Types.ObjectId(cursor) }
        : { $lt: new mongoose.Types.ObjectId(cursor) };
    }

    const page = cursor || req.query.page === undefined ? null : Math.max(parseInt(req.query.page, 10) || 1, 1);
    const [members, totalRecords] = await Promise.all([
      User.find(query)
        .select('-password -resetPasswordToken -resetPasswordExpire')
        .sort({ _id: sort === 'asc' ? 1 : -1 })
        .skip(page === null ? 0 : (page - 1) * pageLimit)
        .limit(pageLimit + 1),
      page === null ? null : User.countDocuments(query)
    ]);

    const hasNextPage = members.length > pageLimit;
    if (hasNextPage) members.pop();

    const nextCursor = members.length > 0 ? members[members.length - 1]._id : null;

    return res.json({
      success: true,
      count: totalRecords ?? members.length,
      ...(page !== null && { page, limit: pageLimit, totalPages: Math.ceil(totalRecords / pageLimit) }),
      hasNextPage,
      nextCursor,
      data: members.map(withProfileRole)
    });

  } catch (err) {
    logger.error('List Staff Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.autocomplete = async (req, res) => {
  try {
    const { term, regex, limit } = parseAutocompleteQuery(req.query);
    if (!term) return res.json({ success: true, count: 0, data: [] });

    const query = {
      clinicId: req.clinicId,
      isActive: true,
      role: { $in: ALLOWED_ROLES },
      $or: [
        { staffname: regex },
        { email: regex },
        { phone: regex }
      ]
    };

    if (ALLOWED_ROLES.includes(req.query.role)) query.role = req.query.role;

    const members = await User.find(query)
      .select('staffname email phone role profileRole specialization')
      .sort({ staffname: 1 })
      .limit(limit)
      .lean();

    const data = members.map((member) => ({
      id: member._id,
      value: member._id,
      label: member.staffname,
      subtitle: [profileRoleFor(member), member.specialization || member.email].filter(Boolean).join(' · '),
      profileRole: profileRoleFor(member),
      email: member.email,
      phone: member.phone
    }));

    return res.json({ success: true, count: data.length, data });
  } catch (err) {
    logger.error('Staff autocomplete error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Get Staff / Doctor By ID ─────────────────────────────────────────────────

exports.getStaffById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid ID' });
    }

    const member = await User.findOne({
      _id: id,
      clinicId: req.clinicId,
      role: { $in: ALLOWED_ROLES }
    }).select('-password -resetPasswordToken -resetPasswordExpire');

    if (!member) {
      return res.status(404).json({ success: false, message: 'Member not found' });
    }

    return res.json({ success: true, data: withProfileRole(member) });

  } catch (err) {
    logger.error('Get Member Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Update Staff / Doctor ────────────────────────────────────────────────────

exports.updateStaff = async (req, res) => {
  try {
    const access = readAccessMatrix(req);
    if (access.status) {
      return res.status(access.status).json({ success: false, message: access.message });
    }

    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid ID' });
    }

    const safeUpdates = readTeamMemberFields(req.body);

    if (access.value) safeUpdates.accessMatrix = access.value;
    if (Object.hasOwn(safeUpdates, 'profileRole')) {
      if (typeof safeUpdates.profileRole !== 'string') {
        return res.status(400).json({ success: false, message: 'profileRole must be a string' });
      }
      safeUpdates.profileRole = decodeDropdownCode('profileRole', safeUpdates.profileRole.trim());
    }

    // The form uses ST for a general staff member; the API stores STAFF.
    if (req.body.role !== undefined) {
      if (typeof req.body.role !== 'string') {
        return res.status(400).json({ success: false, message: 'Invalid role' });
      }
      const requestedRole = req.body.role === 'ST' ? 'STAFF' : req.body.role;
      if (!ALLOWED_ROLES.includes(requestedRole)) {
        return res.status(400).json({
          success: false,
          message: `Invalid role. Allowed roles: ${ALLOWED_ROLES.join(', ')}`
        });
      }
      safeUpdates.role = requestedRole;
    }

    // The form has separate name inputs; keep the legacy display name in sync.
    if (req.body.firstName !== undefined || req.body.lastName !== undefined) {
      if ((req.body.firstName !== undefined && typeof req.body.firstName !== 'string') ||
          (req.body.lastName !== undefined && typeof req.body.lastName !== 'string')) {
        return res.status(400).json({ success: false, message: 'firstName and lastName must be strings' });
      }
      const firstName = (req.body.firstName ?? '').trim();
      const lastName = (req.body.lastName ?? '').trim();
      safeUpdates.staffname = `${firstName} ${lastName}`.trim();
    }

    if (Object.hasOwn(safeUpdates, 'staffname')) {
      if (typeof safeUpdates.staffname !== 'string' || !safeUpdates.staffname.trim()) {
        return res.status(400).json({ success: false, message: 'staffname must be a non-empty string' });
      }
      safeUpdates.staffname = safeUpdates.staffname.trim();
    }
    if (Object.hasOwn(safeUpdates, 'phone')) {
      if (typeof safeUpdates.phone !== 'string' || !safeUpdates.phone.trim()) {
        return res.status(400).json({ success: false, message: 'phone must be a non-empty string' });
      }
      safeUpdates.phone = safeUpdates.phone.trim();
    }

    if (Object.hasOwn(safeUpdates, 'email')) {
      if (typeof safeUpdates.email !== 'string') {
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }
      safeUpdates.email = safeUpdates.email.trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(safeUpdates.email)) {
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }
      const emailExists = await User.findOne({
        email: safeUpdates.email,
        _id: { $ne: id }
      });
      if (emailExists) {
        return res.status(409).json({ success: false, message: 'Email already in use' });
      }
    }

    const member = await User.findOneAndUpdate(
      { _id: id, clinicId: req.clinicId, role: { $in: ALLOWED_ROLES } },
      safeUpdates,
      { returnDocument: 'after', runValidators: true }
    ).select('-password -resetPasswordToken -resetPasswordExpire');

    if (!member) {
      return res.status(404).json({ success: false, message: 'Member not found' });
    }

    logger.info(`Member updated: ${id} by admin: ${req.user._id}`);

    return res.json({ success: true, message: 'Updated successfully', data: withProfileRole(member) });

  } catch (err) {
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    if (err.code === 11000) {
      const message = err.keyPattern?.email ? 'Email already in use' : 'Duplicate member field';
      return res.status(409).json({ success: false, message });
    }
    logger.error('Update Member Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Delete Staff / Doctor ────────────────────────────────────────────────────

exports.deleteStaff = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid ID' });
    }

    const member = await User.findOneAndDelete({
      _id: id,
      clinicId: req.clinicId,
      role: { $in: ALLOWED_ROLES }
    });

    if (!member) {
      return res.status(404).json({ success: false, message: 'Member not found' });
    }

    await removeRecordAttachments({ clinicId: req.clinicId, recordType: 'staff', recordId: member._id });

    logger.info(`Member deleted: ${id} by admin: ${req.user._id}`);

    return res.json({ success: true, message: 'Deleted successfully' });

  } catch (err) {
    logger.error('Delete Member Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
