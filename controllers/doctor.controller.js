const { decodeDropdownCode } = require('../utils/dropdownCodes');
const { clinicAdminRoles } = require('../utils/clinicAdminRoles');
const { profileRoleFor, withProfileRole } = require('../utils/publicProfileRole');
const { readAccessMatrix } = require('../utils/accessMatrix');
const { isValidAssetUrl } = require('../utils/userProfileFields');
const readTeamMemberFields = require('../utils/teamMemberFields');
const User = require('../models/User');
const Appointment = require('../models/Appointment');
const Attachment = require('../models/Attachment');
const removeRecordAttachments = require('../utils/removeRecordAttachments');
const mongoose = require('mongoose');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const sendEmail = require('../utils/sendEmail');
const logger = require('../utils/logger');
const { parseAutocompleteQuery } = require('../utils/autocomplete');

const discardProfileUpload = async (file) => {
  if (file?.path) await fs.promises.unlink(file.path).catch(() => {});
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const generateStrongPassword = () => {
  const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const lower = 'abcdefghijklmnopqrstuvwxyz';
  const numbers = '0123456789';
  const special = '@$!%*?&';
  const all = upper + lower + numbers + special;

  const password = [
    upper[Math.floor(Math.random() * upper.length)],
    lower[Math.floor(Math.random() * lower.length)],
    numbers[Math.floor(Math.random() * numbers.length)],
    special[Math.floor(Math.random() * special.length)],
    ...Array.from({ length: 8 }, () => all[Math.floor(Math.random() * all.length)])
  ];

  return password.sort(() => Math.random() - 0.5).join('');
};

const sendDoctorWelcomeEmails = async ({ doctor, admin, rawPassword }) => {
  const doctorHtml = `
    <h2>Welcome to ${admin.clinicName}!</h2>
    <p>Hi Dr. ${doctor.staffname},</p>
    <p>Your doctor account has been created. Here are your login credentials:</p>
    <table style="border-collapse:collapse; margin:16px 0;">
      <tr>
        <td style="padding:8px 16px 8px 0; font-weight:bold;">Email:</td>
        <td style="padding:8px 0;">${doctor.email}</td>
      </tr>
      <tr>
        <td style="padding:8px 16px 8px 0; font-weight:bold;">Password:</td>
        <td style="padding:8px 0;">${rawPassword}</td>
      </tr>
      ${doctor.specialization ? `
      <tr>
        <td style="padding:8px 16px 8px 0; font-weight:bold;">Specialization:</td>
        <td style="padding:8px 0;">${doctor.specialization}</td>
      </tr>` : ''}
    </table>
    <p style="color:#e53e3e;">
      <strong>Please change your password immediately after logging in.</strong>
    </p>
    <p>Login here: <a href="${process.env.FRONTEND_URL}/login">${process.env.FRONTEND_URL}/login</a></p>
    <br/>
    <p>Regards,<br/>${admin.clinicName} Team</p>
  `;

  const adminHtml = `
    <h2>New Doctor Added — ${admin.clinicName}</h2>
    <p>A new doctor account has been created:</p>
    <table style="border-collapse:collapse; margin:16px 0;">
      <tr>
        <td style="padding:8px 16px 8px 0; font-weight:bold;">Name:</td>
        <td style="padding:8px 0;">Dr. ${doctor.staffname}</td>
      </tr>
      <tr>
        <td style="padding:8px 16px 8px 0; font-weight:bold;">Email:</td>
        <td style="padding:8px 0;">${doctor.email}</td>
      </tr>
      <tr>
        <td style="padding:8px 16px 8px 0; font-weight:bold;">Phone:</td>
        <td style="padding:8px 0;">${doctor.phone || 'N/A'}</td>
      </tr>
      ${doctor.specialization ? `
      <tr>
        <td style="padding:8px 16px 8px 0; font-weight:bold;">Specialization:</td>
        <td style="padding:8px 0;">${doctor.specialization}</td>
      </tr>` : ''}
      <tr>
        <td style="padding:8px 16px 8px 0; font-weight:bold;">Temporary Password:</td>
        <td style="padding:8px 0;">${rawPassword}</td>
      </tr>
    </table>
    <p>This is an automated notification.</p>
  `;

  await Promise.all([
    sendEmail({
      to: doctor.email,
      subject: `Welcome to ${admin.clinicName} — Your Login Credentials`,
      html: doctorHtml
    }),
    sendEmail({
      to: admin.email, // ✅ ADMIN user's email = clinic's email
      subject: `New Doctor Added — Dr. ${doctor.staffname}`,
      html: adminHtml
    })
  ]);
};

// ─── Create Doctor ────────────────────────────────────────────────────────────

exports.create = async (req, res) => {
  try {
    const access = readAccessMatrix(req);
    if (access.status) {
      await discardProfileUpload(req.file);
      return res.status(access.status).json({ success: false, message: access.message });
    }

    const { staffname, email, phone, specialization, available } = req.body;
    const registrationNumber = typeof req.body.registrationNumber === 'string' ? req.body.registrationNumber.trim() : '';

    if (!staffname || !email) {
      await discardProfileUpload(req.file);
      return res.status(400).json({
        success: false,
        message: 'Name and email are required'
      });
    }

    if (!registrationNumber) {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'Medical licence number is required' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      await discardProfileUpload(req.file);
      return res.status(400).json({
        success: false,
        message: 'Invalid email format'
      });
    }

    const exists = await User.findOne({ email: email.trim().toLowerCase() });
    if (exists) {
      await discardProfileUpload(req.file);
      return res.status(409).json({
        success: false,
        message: 'Email already exists'
      });
    }

    const clinicId = req.clinicId;

    // ✅ Fetch ADMIN user as clinic — clinicId in token = ADMIN's _id
    const admin = await User.findOne({
      _id: clinicId,
      role: { $in: ['ADMIN', 'ADMIN_DOCTOR'] }
    }).select('clinicName email');

    if (!admin) {
      await discardProfileUpload(req.file);
      return res.status(404).json({
        success: false,
        message: 'Clinic admin not found'
      });
    }

    const rawPassword = generateStrongPassword();
    const hashedPassword = await bcrypt.hash(rawPassword, 12);

    const profilePic = req.file
      ? `${(process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '')}/uploads/profiles/${req.file.filename}`
      : req.body.profilePic;
    if (profilePic !== undefined && !isValidAssetUrl(profilePic)) {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'profilePic must be a valid HTTP or HTTPS URL' });
    }
    const doctor = await User.create({
      ...readTeamMemberFields(req.body),
      ...(access.value && { accessMatrix: access.value }),
      clinicId, // ✅ ADMIN's _id
      staffname: staffname.trim(),
      email: email.trim().toLowerCase(),
      phone: phone?.trim(),
      password: hashedPassword,
      role: 'DOCTOR',
      profilePic,
      specialization: specialization?.trim(),
      registrationNumber,
      available: available ?? true
    });

    // ✅ Non-blocking — doctor is created even if email fails
    sendDoctorWelcomeEmails({ doctor, admin, rawPassword }).catch((emailErr) => {
      logger.error('Doctor welcome email failed', {
        doctorId: doctor._id,
        error: emailErr.message
      });
    });

    logger.info(`Doctor created: ${doctor._id} for clinic admin: ${clinicId}`);

    const { password: _pw, resetPasswordToken, resetPasswordExpire, ...safeDoctor } = withProfileRole(doctor);

    return res.status(201).json({
      success: true,
      message: 'Doctor created successfully. Login credentials sent via email.',
      data: safeDoctor
    });

  } catch (err) {
    await discardProfileUpload(req.file);
    if (err.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    if (err.code === 11000 && err.keyPattern?.email) {
      return res.status(409).json({ success: false, message: 'Email already exists' });
    }
    logger.error('Create Doctor Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── List Doctors ─────────────────────────────────────────────────────────────

exports.list = async (req, res) => {
  try {
    const {
      cursor,
      limit = 10,
      specialization,
      search,
      active,
      sort = 'desc'
    } = req.query;

    const pageLimit = Math.min(Math.max(parseInt(limit) || 10, 1), 100);

    const query = {
      clinicId: req.clinicId,
      isActive: true,
      isDeleted: { $ne: true },
      role: 'DOCTOR',
      profileRole: { $ne: 'Owner and Doctor' }
    };

    if (specialization) {
      query.specialization = { $regex: specialization.trim(), $options: 'i' };
    }

    const { term, regex } = parseAutocompleteQuery({ search });
    if (term) query.$or = ['staffname', 'email', 'phone', 'specialization'].map(field => ({ [field]: regex }));

    if (active !== undefined) {
      query.available = active === 'true';
    }

    if (cursor) {
      if (!mongoose.Types.ObjectId.isValid(cursor)) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }
      query._id = sort === 'asc'
        ? { $gt: new mongoose.Types.ObjectId(cursor) }
        : { $lt: new mongoose.Types.ObjectId(cursor) };
    }

    const page = cursor || req.query.page === undefined ? null : Math.max(parseInt(req.query.page, 10) || 1, 1);
    const [doctors, totalRecords] = await Promise.all([
      User.find(query)
        .select('-password -resetPasswordToken -resetPasswordExpire')
        .sort({ _id: sort === 'asc' ? 1 : -1 })
        .skip(page === null ? 0 : (page - 1) * pageLimit)
        .limit(pageLimit + 1),
      page === null ? null : User.countDocuments(query)
    ]);

    const hasNextPage = doctors.length > pageLimit;
    if (hasNextPage) doctors.pop();

    const nextCursor = doctors.length > 0 ? doctors[doctors.length - 1]._id : null;

    return res.json({
      success: true,
      count: totalRecords ?? doctors.length,
      ...(page !== null && { page, limit: pageLimit, totalPages: Math.ceil(totalRecords / pageLimit) }),
      hasNextPage,
      nextCursor,
      data: doctors.map(withProfileRole)
    });

  } catch (err) {
    logger.error('List Doctors Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.autocomplete = async (req, res) => {
  try {
    const { term, regex, limit } = parseAutocompleteQuery(req.query);
    const clinicDoctors = {
      $or: [
        { clinicId: req.clinicId, role: 'DOCTOR' },
        { _id: req.clinicId, role: { $in: clinicAdminRoles } }
      ]
    };
    const conditions = [clinicDoctors];
    if (term) {
      conditions.push(
        {
          $or: [
            { staffname: regex },
            { firstName: regex },
            { lastName: regex },
            { email: regex },
            { specialization: regex }
          ]
        }
      );
    }
    const doctors = await User.find({ isDeleted: { $ne: true }, isActive: true, $and: conditions })
      .select('staffname firstName lastName email phone specialization available role profileRole')
      .sort({ staffname: 1 })
      .limit(limit)
      .lean();

    const data = doctors.map((doctor) => ({
      id: doctor._id,
      value: doctor._id,
      label: doctor.staffname || [doctor.firstName, doctor.lastName].filter(Boolean).join(' '),
      subtitle: doctor.specialization || doctor.email,
      email: doctor.email,
      phone: doctor.phone,
      profileRole: profileRoleFor(doctor),
      specialization: doctor.specialization,
      available: doctor.available
    }));

    return res.json({ success: true, count: data.length, data });
  } catch (err) {
    logger.error('Doctor autocomplete error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Get Doctor By ID ─────────────────────────────────────────────────────────

exports.getById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid doctor ID' });
    }

    const doctor = await User.findOne({
      _id: id,
      clinicId: req.clinicId,
      isActive: true,
      isDeleted: { $ne: true },
      $or: [
        { role: 'DOCTOR' },
        { role: 'ADMIN_DOCTOR' },
        { role: 'ADMIN' }
      ]
    }).select('-password -resetPasswordToken -resetPasswordExpire');

    if (!doctor) {
      return res.status(404).json({ success: false, message: 'Doctor not found' });
    }

    const [total, completed, pending, cancelled, documents] = await Promise.all([
      Appointment.countDocuments({ clinicId: req.clinicId, doctorId: doctor._id }),
      Appointment.countDocuments({ clinicId: req.clinicId, doctorId: doctor._id, status: 'COMPLETED' }),
      Appointment.countDocuments({ clinicId: req.clinicId, doctorId: doctor._id, status: 'PENDING' }),
      Appointment.countDocuments({ clinicId: req.clinicId, doctorId: doctor._id, status: 'CANCELLED' }),
      Attachment.find({ clinicId: req.clinicId, recordType: 'doctor', recordId: doctor._id })
        .select('originalName contentType size uploadedBy createdAt')
        .sort({ createdAt: -1, _id: -1 })
        .lean()
    ]);

    return res.json({
      success: true,
      data: {
        doctor: withProfileRole(doctor),
        documents: documents.map((document) => ({
          id: document._id,
          originalName: document.originalName,
          contentType: document.contentType,
          size: document.size,
          uploadedBy: document.uploadedBy,
          createdAt: document.createdAt,
          downloadUrl: `/api/doctors/${doctor._id}/attachments/${document._id}`,
          previewUrl: `/api/doctors/${doctor._id}/attachments/${document._id}/preview`
        })),
        appointmentStats: { total, completed, pending, cancelled }
      }
    });

  } catch (err) {
    logger.error('Get Doctor Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Update Doctor ────────────────────────────────────────────────────────────

exports.update = async (req, res) => {
  try {
    const access = readAccessMatrix(req);
    if (access.status) {
      await discardProfileUpload(req.file);
      return res.status(access.status).json({ success: false, message: access.message });
    }

    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'Invalid doctor ID' });
    }

    if (Object.keys(req.body).some((key) => key.startsWith('$') || key.startsWith('accessMatrix.'))) {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'Invalid update fields.' });
    }

    // ✅ Strip sensitive fields — can never be updated via this endpoint
    const {
      password,
      role,
      clinicId,
      resetPasswordToken,
      resetPasswordExpire,
      plan,
      accessMatrix,
      ...safeUpdates
    } = req.body;

    if (access.value) safeUpdates.accessMatrix = access.value;
    if (typeof safeUpdates.profileRole === 'string') {
      safeUpdates.profileRole = decodeDropdownCode('profileRole', safeUpdates.profileRole.trim());
    }

    if (req.file) {
      safeUpdates.profilePic = `${(process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '')}/uploads/profiles/${req.file.filename}`;
    } else if (safeUpdates.profilePic !== undefined && !isValidAssetUrl(safeUpdates.profilePic)) {
      return res.status(400).json({ success: false, message: 'profilePic must be a valid HTTP or HTTPS URL' });
    }

    if (Object.hasOwn(safeUpdates, 'registrationNumber')) {
      const value = safeUpdates.registrationNumber;
      if (typeof value !== 'string' || !value.trim()) {
        await discardProfileUpload(req.file);
        return res.status(400).json({ success: false, message: 'Medical licence number is required' });
      }
      safeUpdates.registrationNumber = value.trim();
    }

    if (safeUpdates.email) {
      safeUpdates.email = safeUpdates.email.trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(safeUpdates.email)) {
        await discardProfileUpload(req.file);
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }

      const emailExists = await User.findOne({
        email: safeUpdates.email,
        _id: { $ne: id }
      });
      if (emailExists) {
        await discardProfileUpload(req.file);
        return res.status(409).json({ success: false, message: 'Email already in use' });
      }
    }

    const doctor = await User.findOneAndUpdate(
      { _id: id, clinicId: req.clinicId, role: access.value ? 'DOCTOR' : { $in: ['DOCTOR', 'ADMIN', 'ADMIN_DOCTOR'] } },
      safeUpdates,
      { new: true, runValidators: true }
    ).select('-password -resetPasswordToken -resetPasswordExpire');

    if (!doctor) {
      await discardProfileUpload(req.file);
      return res.status(404).json({ success: false, message: 'Doctor not found' });
    }

    logger.info(`Doctor updated: ${id} by admin: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Doctor updated successfully',
      data: withProfileRole(doctor)
    });

  } catch (err) {
    await discardProfileUpload(req.file);
    logger.error('Update Doctor Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Delete Doctor ────────────────────────────────────────────────────────────

exports.remove = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid doctor ID' });
    }

    const appointmentCount = await Appointment.countDocuments({
      clinicId: req.clinicId,
      doctorId: id
    });

    if (appointmentCount > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete doctor with ${appointmentCount} existing appointment(s). Consider deactivating instead.`
      });
    }

    const doctor = await User.findOneAndDelete({
      _id: id,
      clinicId: req.clinicId,
      role: 'DOCTOR'
    });

    if (!doctor) {
      return res.status(404).json({ success: false, message: 'Doctor not found' });
    }

    await removeRecordAttachments({ clinicId: req.clinicId, recordType: 'doctor', recordId: doctor._id });

    logger.info(`Doctor deleted: ${id} by admin: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Doctor deleted successfully'
    });

  } catch (err) {
    logger.error('Delete Doctor Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
