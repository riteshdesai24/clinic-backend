const { decodeDropdownCode } = require('../utils/dropdownCodes');
const { clinicFounderRoles } = require('../utils/clinicFounderRoles');
const { profileRoleFor, withProfileRole } = require('../utils/publicProfileRole');
const { readAccessMatrix } = require('../utils/accessMatrix');
const { isValidAssetUrl } = require('../utils/userProfileFields');
const readTeamMemberFields = require('../utils/teamMemberFields');
const unsafeKeys = require('../utils/unsafeKeys');
const User = require('../models/User');
const Appointment = require('../models/Appointment');
const Attachment = require('../models/Attachment');
const removeRecordAttachments = require('../utils/removeRecordAttachments');
const { validId } = require('../db/id');
const fs = require('fs');
const logger = require('../utils/logger');
const { parseAutocompleteQuery } = require('../utils/autocomplete');

const directoryFields='_id staffname firstName lastName specialization available role';
const directoryEntry=user=>Object.fromEntries(directoryFields.split(' ').map(key=>[key,user[key]]));
const EXTRA_DOCTOR_FIELDS = [
  'available', 'isDoctorListVisible', 'loginEnabled', 'mobileAppAccessEnabled',
  'isConsultant', 'isOrthodontist', 'isTeleCaller', 'isMarketing', 'isAccountant',
  'phone2', 'phoneCountryCode', 'phone2CountryCode', 'workEmail', 'center', 'title',
  'middleNames', 'registrationAuthority', 'whatsapp', 'website',
  'workingHours', 'specialWorkingHours1', 'specialWorkingHours2', 'profilePic'
];

const discardProfileUpload = async (file) => {
  if (file?.path) await fs.promises.unlink(file.path).catch(() => {});
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const teamInvitation = require('../utils/teamInvitation');

exports.create = async (req, res) => {
  try {
    if (req.body && unsafeKeys(req.body)) {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'Invalid request keys' });
    }
    if(req.user.role==='Staff' && ['accessMatrix','profileRole','role','roles','rights','tokenVersion','loginEnabled','isActive','owner_id'].some(k=>Object.hasOwn(req.body,k))){
      await discardProfileUpload(req.file);
      return res.status(403).json({success:false,message:'Cannot grant permissions'});
    }
    const access = readAccessMatrix(req);
    if (access.status) {
      await discardProfileUpload(req.file);
      return res.status(access.status).json({ success: false, message: access.message });
    }

    const { staffname, email, phone, specialization, available } = req.body;
    const registrationNumber = typeof req.body.registrationNumber === 'string' ? req.body.registrationNumber.trim() : '';

    if (typeof staffname !== 'string' || !staffname.trim() || typeof email !== 'string' || !email.trim()) {
      await discardProfileUpload(req.file);
      return res.status(400).json({
        success: false,
        message: 'Name and email are required'
      });
    }
    if (phone !== undefined && typeof phone !== 'string') {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'phone must be a string' });
    }
    if (specialization !== undefined && typeof specialization !== 'string') {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'specialization must be a string' });
    }
    if (available !== undefined && typeof available !== 'boolean') {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'available must be a boolean' });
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

    const owner_id = req.owner_id;

    // ✅ Fetch Owner user as clinic — owner_id in token = Owner's _id
    const founder = await User.findOne({
      _id: owner_id,
      role: { IN: ['Owner', 'Owner and Doctor'] }
    }).select('clinicName email');

    if (!founder) {
      await discardProfileUpload(req.file);
      return res.status(404).json({
        success: false,
        message: 'Clinic founder not found'
      });
    }

    const invitation = await teamInvitation();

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
      owner_id, // ✅ Owner's _id
      staffname: staffname.trim(),
      email: email.trim().toLowerCase(),
      phone: phone?.trim(),
      ...invitation.fields,
      role: 'Doctor',
      profilePic,
      specialization: specialization?.trim(),
      registrationNumber,
      available: available ?? true
    });

    // ✅ Non-blocking — doctor is created even if email fails
    invitation.send(doctor.email, {
      name: doctor.staffname,
      clinicName: founder.clinicName,
      role: doctor.role
    }).catch((emailErr) => {
      logger.error('Doctor welcome email failed', {
        doctorId: doctor._id,
        error: emailErr.message
      });
    });

    logger.info(`Doctor created: ${doctor._id} for clinic founder: ${owner_id}`);

    const { password: _pw, resetPasswordToken, resetPasswordExpire, ...safeDoctor } = withProfileRole(doctor);

    return res.status(201).json({
      success: true,
      message: 'Doctor created successfully. Password setup link sent via email.',
      data: req.user.role==='Staff'?directoryEntry(doctor):safeDoctor
    });

  } catch (err) {
    await discardProfileUpload(req.file);
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    if (err.code === 11000 && err.keyPattern?.email) {
      return res.status(409).json({ success: false, message: 'Email already exists' });
    }
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: 'Duplicate doctor record' });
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
      owner_id: req.owner_id,
      isActive: true,
      isDeleted: { NE: true },
      role: { IN: ['Owner','Owner and Doctor','Doctor'] }
    };

    if (specialization !== undefined) {
      if (typeof specialization !== 'string') {
        return res.status(400).json({ success: false, message: 'Invalid specialization filter' });
      }
      if (specialization.trim()) {
        query.specialization = parseAutocompleteQuery({ search: specialization }).regex;
      }
    }

    const { term, regex } = parseAutocompleteQuery({ search });
    if (term) query.OR = ['staffname', 'email', 'phone', 'specialization'].map(field => ({ [field]: regex }));

    if (active !== undefined) {
      if (!['true', 'false'].includes(String(active))) {
        return res.status(400).json({ success: false, message: 'active must be true or false' });
      }
      query.available = active === 'true';
    }

    if (cursor) {
      if (!validId(cursor)) {
        return res.status(400).json({ success: false, message: 'Invalid cursor' });
      }
      query._id = sort === 'asc'
        ? { GT: String(cursor) }
        : { LT: String(cursor) };
    }

    const page = cursor || req.query.page === undefined ? null : Math.max(parseInt(req.query.page, 10) || 1, 1);
    const [doctors, totalRecords] = await Promise.all([
      User.find(query)
        .select(req.user.role==='Staff'?directoryFields:'-password -resetPasswordToken -resetPasswordExpire')
        .sort({ _id: sort === 'asc' ? 1 : -1 })
        .skip(page === null ? 0 : (page - 1) * pageLimit)
        .limit(pageLimit + 1),
      page === null ? null : User.count(query)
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
      OR: [
        { owner_id: req.owner_id, role: 'Doctor' },
        { _id: req.owner_id, role: { IN: clinicFounderRoles } }
      ]
    };
    const conditions = [clinicDoctors];
    if (term) {
      conditions.push(
        {
          OR: [
            { staffname: regex },
            { firstName: regex },
            { lastName: regex },
            { email: regex },
            { specialization: regex }
          ]
        }
      );
    }
    const doctors = await User.find({ isDeleted: { NE: true }, isActive: true, AND: conditions })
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

    if (!validId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid doctor ID' });
    }

    const doctor = await User.findOne({
      _id: id,
      owner_id: req.owner_id,
      isActive: true,
      isDeleted: { NE: true },
      OR: [
        { role: 'Doctor' },
        { role: 'Owner and Doctor' },
        { role: 'Owner' }
      ]
    }).select(req.user.role==='Staff'?directoryFields:'-password -resetPasswordToken -resetPasswordExpire');

    if (!doctor) {
      return res.status(404).json({ success: false, message: 'Doctor not found' });
    }

    if(req.user.role==='Staff')return res.json({success:true,data:{doctor:directoryEntry(doctor)}});
    const [total, completed, pending, cancelled, documents] = await Promise.all([
      Appointment.count({ owner_id: req.owner_id, doctorId: doctor._id }),
      Appointment.count({ owner_id: req.owner_id, doctorId: doctor._id, status: 'COMPLETED' }),
      Appointment.count({ owner_id: req.owner_id, doctorId: doctor._id, status: 'PENDING' }),
      Appointment.count({ owner_id: req.owner_id, doctorId: doctor._id, status: 'CANCELLED' }),
      Attachment.find({ owner_id: req.owner_id, recordType: 'doctor', recordId: doctor._id })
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
    if (req.body && unsafeKeys(req.body)) {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'Invalid request keys' });
    }
    if(req.user.role==='Staff' && ['accessMatrix','profileRole','role','roles','rights','tokenVersion','loginEnabled','isActive','owner_id'].some(k=>Object.hasOwn(req.body,k))){
      await discardProfileUpload(req.file);
      return res.status(403).json({success:false,message:'Cannot grant permissions'});
    }
    const access = readAccessMatrix(req);
    if (access.status) {
      await discardProfileUpload(req.file);
      return res.status(access.status).json({ success: false, message: access.message });
    }

    const { id } = req.params;

    if (!validId(id)) {
      await discardProfileUpload(req.file);
      return res.status(400).json({ success: false, message: 'Invalid doctor ID' });
    }

    const safeUpdates = readTeamMemberFields(req.body);
    for (const field of EXTRA_DOCTOR_FIELDS) {
      if (Object.hasOwn(req.body, field)) safeUpdates[field] = req.body[field];
    }

    if (access.value) safeUpdates.accessMatrix = access.value;
    if (Object.hasOwn(safeUpdates, 'profileRole')) {
      if (typeof safeUpdates.profileRole !== 'string') {
        await discardProfileUpload(req.file);
        return res.status(400).json({ success: false, message: 'profileRole must be a string' });
      }
      safeUpdates.profileRole = decodeDropdownCode('profileRole', safeUpdates.profileRole.trim());
    }

    if (req.file) {
      safeUpdates.profilePic = `${(process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '')}/uploads/profiles/${req.file.filename}`;
    } else if (safeUpdates.profilePic !== undefined && !isValidAssetUrl(safeUpdates.profilePic)) {
      return res.status(400).json({ success: false, message: 'profilePic must be a valid HTTP or HTTPS URL' });
    }

    if (Object.hasOwn(safeUpdates, 'staffname')) {
      if (typeof safeUpdates.staffname !== 'string' || !safeUpdates.staffname.trim()) {
        await discardProfileUpload(req.file);
        return res.status(400).json({ success: false, message: 'staffname must be a non-empty string' });
      }
      safeUpdates.staffname = safeUpdates.staffname.trim();
    }

    if (Object.hasOwn(safeUpdates, 'registrationNumber')) {
      const value = safeUpdates.registrationNumber;
      if (typeof value !== 'string' || !value.trim()) {
        await discardProfileUpload(req.file);
        return res.status(400).json({ success: false, message: 'Medical licence number is required' });
      }
      safeUpdates.registrationNumber = value.trim();
    }

    if (Object.hasOwn(safeUpdates, 'email')) {
      if (typeof safeUpdates.email !== 'string') {
        await discardProfileUpload(req.file);
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }
      safeUpdates.email = safeUpdates.email.trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(safeUpdates.email)) {
        await discardProfileUpload(req.file);
        return res.status(400).json({ success: false, message: 'Invalid email format' });
      }

      const emailExists = await User.findOne({
        email: safeUpdates.email,
        _id: { NE: id }
      });
      if (emailExists) {
        await discardProfileUpload(req.file);
        return res.status(409).json({ success: false, message: 'Email already in use' });
      }
    }

    const doctor = await User.findOneAndUpdate(
      { _id: id, owner_id: req.owner_id, role: access.value ? 'Doctor' : { IN: ['Doctor', 'Owner', 'Owner and Doctor'] } },
      safeUpdates,
      { returnDocument: 'after', runValidators: true }
    ).select(req.user.role==='Staff'?directoryFields:'-password -resetPasswordToken -resetPasswordExpire');

    if (!doctor) {
      await discardProfileUpload(req.file);
      return res.status(404).json({ success: false, message: 'Doctor not found' });
    }

    logger.info(`Doctor updated: ${id} by founder: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Doctor updated successfully',
      data: withProfileRole(doctor)
    });

  } catch (err) {
    await discardProfileUpload(req.file);
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    if (err.code === 11000) {
      const message = err.keyPattern?.email ? 'Email already in use' : 'Duplicate doctor field';
      return res.status(409).json({ success: false, message });
    }
    logger.error('Update Doctor Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Delete Doctor ────────────────────────────────────────────────────────────

exports.remove = async (req, res) => {
  try {
    const { id } = req.params;

    if (!validId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid doctor ID' });
    }

    const appointmentCount = await Appointment.count({
      owner_id: req.owner_id,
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
      owner_id: req.owner_id,
      role: 'Doctor'
    });

    if (!doctor) {
      return res.status(404).json({ success: false, message: 'Doctor not found' });
    }

    await removeRecordAttachments({ owner_id: req.owner_id, recordType: 'doctor', recordId: doctor._id });

    logger.info(`Doctor deleted: ${id} by founder: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Doctor deleted successfully'
    });

  } catch (err) {
    logger.error('Delete Doctor Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
