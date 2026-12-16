const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const Attachment = require('../models/Attachment');
const removeRecordAttachments = require('../utils/removeRecordAttachments');
const mongoose = require('mongoose');
const logger = require('../utils/logger');
const { parseAutocompleteQuery } = require('../utils/autocomplete');

// Fields the client is allowed to set. Keeps req.body from silently writing
// clinicId, isActive, timestamps, etc. via a stray extra key.
const ALLOWED_FIELDS = [
  'title', 'firstName', 'middleName', 'lastName', 'suffix',
  'gender', 'dob', 'age', 'maritalStatus',

  'phone', 'email', 'alternatePhone', 'preferredContactMethod',
  'whatsappNumber', 'otherMobile', 'workEmail',
  'landlineNumber', 'areaCode',
  'emergencyContactName', 'emergencyRelationship', 'emergencyContactNumber',
  'emergencyContactEmail',
  'spouseName', 'spouseContactNumber', 'generalPractitioner',

  'address1', 'address2', 'address3', 'locality', 'city', 'state',
  'country', 'pincode',

  'medicalAllergies', 'medicalConditions', 'dentalConditions',
  'currentMedications', 'chronicConditions', 'height', 'weight', 'pastSurgeries',
  'previousHospitalizations', 'familyHistory', 'smokingStatus',
  'alcoholConsumption', 'exerciseFrequency', 'dietaryHabits', 'allergicTo', 'habits',

  'insuranceCompany', 'insuranceSubCompany', 'insurancePolicy',
  'insuranceIdNumber', 'insuranceGroupNumber', 'policyHolderName',
  'insuranceRelationship', 'insurancePhone', 'secondaryInsuranceProvider',
  'secondaryInsurancePolicy', 'billingMethod', 'paymentCreditCard',
  'paymentDebitCard', 'paymentCash', 'paymentCheck', 'paymentOnline',
  'communicationReminders', 'communicationLabResults',
  'communicationPrescriptions', 'communicationNewsletter',

  'language', 'religion', 'occupation', 'ethnicGroup', 'race',
  'bloodGroup', 'discProfile'
];

const STRING_FIELDS = new Set([
  'title', 'firstName', 'middleName', 'lastName', 'suffix',
  'gender', 'maritalStatus',
  'phone', 'email', 'alternatePhone', 'preferredContactMethod',
  'whatsappNumber', 'otherMobile', 'workEmail',
  'landlineNumber', 'areaCode',
  'emergencyContactName', 'emergencyRelationship', 'emergencyContactNumber',
  'emergencyContactEmail',
  'spouseName', 'spouseContactNumber', 'generalPractitioner',
  'address1', 'address2', 'address3', 'locality', 'city', 'state',
  'country', 'pincode',
  'medicalAllergies', 'currentMedications', 'chronicConditions', 'pastSurgeries',
  'previousHospitalizations', 'familyHistory', 'smokingStatus',
  'alcoholConsumption', 'exerciseFrequency', 'dietaryHabits', 'allergicTo', 'habits',
  'insuranceCompany', 'insuranceSubCompany', 'insurancePolicy',
  'insuranceIdNumber', 'insuranceGroupNumber', 'policyHolderName',
  'insuranceRelationship', 'insurancePhone', 'secondaryInsuranceProvider',
  'secondaryInsurancePolicy', 'billingMethod',
  'language', 'religion', 'occupation', 'ethnicGroup', 'race',
  'bloodGroup', 'discProfile'
]);

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function pickAllowed(body) {
  const out = {};
  for (const key of ALLOWED_FIELDS) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  return out;
}

function sanitize(data) {
  for (const field of STRING_FIELDS) {
    if (data[field] === undefined || data[field] === null) continue;
    if (typeof data[field] !== 'string') {
      return { error: `${field} must be a string` };
    }
    data[field] = data[field].trim();
  }
  if (data.email) {
    data.email = data.email.toLowerCase();
    if (!EMAIL_REGEX.test(data.email)) return { error: 'Invalid email format' };
  }
  if (data.workEmail) {
    data.workEmail = data.workEmail.toLowerCase();
    if (!EMAIL_REGEX.test(data.workEmail)) return { error: 'Invalid workEmail format' };
  }
  if (data.emergencyContactEmail) {
    data.emergencyContactEmail = data.emergencyContactEmail.toLowerCase();
    if (!EMAIL_REGEX.test(data.emergencyContactEmail)) return { error: 'Invalid emergencyContactEmail format' };
  }
  if (data.gender) {
    const gender = data.gender.toUpperCase();
    data.gender = ({ MA: 'MALE', FE: 'FEMALE', TR: 'TRANSGENDER', UN: 'UNKNOWN' })[gender] || gender;
  }
  if (data.maritalStatus) {
    const maritalStatus = data.maritalStatus.toUpperCase();
    data.maritalStatus = ({ SI: 'SINGLE', MA: 'MARRIED', DI: 'DIVORCED', WI: 'WIDOWED' })[maritalStatus] || maritalStatus;
  }

  // p-multiSelect sends arrays already; guard against a stray string anyway
  for (const listField of ['medicalConditions', 'dentalConditions']) {
    if (data[listField] === undefined) continue;
    if (typeof data[listField] === 'string') data[listField] = [data[listField]];
    if (!Array.isArray(data[listField]) || data[listField].some((item) => typeof item !== 'string')) {
      return { error: `${listField} must be an array of strings` };
    }
  }

  // Empty numeric/date controls should clear these optional fields cleanly.
  for (const field of ['dob', 'age', 'height', 'weight']) {
    if (data[field] === '') data[field] = null;
  }

  return { data };
}

const PHONE_REGEX = /^[0-9+\-\s()]{7,15}$/;

// ─── Create Patient ───────────────────────────────────────────────────────────

exports.create = async (req, res) => {
  try {
    const { data, error } = sanitize(pickAllowed(req.body));
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    // ✅ Validate required fields — matches patientForm required validators
    if (!data.firstName || !data.lastName || !data.phone) {
      return res.status(400).json({
        success: false,
        message: 'First name, last name and phone are required'
      });
    }

    // ✅ Phone format check (basic)
    if (!PHONE_REGEX.test(data.phone)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid phone number format'
      });
    }

    // ✅ Duplicate check — phone unique per clinic
    const exists = await Patient.findOne({
      clinicId: req.clinicId,
      phone: data.phone
    });
    if (exists) {
      return res.status(409).json({
        success: false,
        message: 'Patient with this phone already exists in this clinic'
      });
    }

    const fields = { ...data, clinicId: req.clinicId };
    if (req.patientImport) {
      fields.importDetails = req.patientImport.details;
      if (typeof req.body.isActive === 'boolean') fields.isActive = req.body.isActive;
      if (req.patientImport.preview) {
        await new Patient(fields).validate();
        return res.status(200).json({ success: true });
      }
    }
    const patient = await Patient.create(fields);

    logger.info(`Patient created: ${patient._id} for clinic: ${req.clinicId}`);

    return res.status(201).json({
      success: true,
      message: 'Patient created successfully',
      data: patient
    });

  } catch (err) {
    if (err.code === 11000 && err.keyPattern?.phone) {
      return res.status(409).json({ success: false, message: 'Patient with this phone already exists in this clinic' });
    }
    logger.error('Create Patient Error', { error: err.message, stack: err.stack });
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── List Patients ────────────────────────────────────────────────────────────

exports.getAll = async (req, res) => {
  try {
    const { page = 1, limit = 10, status, includeConditions } = req.query;
    const pageNum = Math.max(parseInt(page) || 1, 1);
    const pageLimit = Math.min(Math.max(parseInt(limit) || 10, 1), 100);
    const clinic = { clinicId: req.clinicId };
    const query = { ...clinic };
    if (status !== 'AL') query.isActive = status !== 'IN';

    const filters = [];
    const values = (input) => (Array.isArray(input) ? input : [input])
      .filter((value) => typeof value === 'string' && value.trim())
      .map((value) => value.trim());
    const regexSource = (value) => parseAutocompleteQuery({ search: value }).regex.source;
    const exact = (value) => new RegExp(`^${regexSource(value)}$`, 'i');
    const { term, regex } = parseAutocompleteQuery(req.query);
    if (term) {
      const fullName = { $concat: [
        { $ifNull: ['$firstName', ''] }, ' ',
        { $ifNull: ['$middleName', ''] }, ' ',
        { $ifNull: ['$lastName', ''] }
      ] };
      filters.push({ $or: [
        ...['firstName', 'lastName', 'phone', 'email', 'workEmail'].map((field) => ({ [field]: regex })),
        { $expr: { $regexMatch: { input: fullName, regex: term.split(/\s+/).map(regexSource).join('\\s+'), options: 'i' } } }
      ] });
    }

    const genders = values(req.query.gender).map((gender) => gender.toUpperCase());
    if (genders.length) query.gender = { $in: genders.flatMap(gender =>
      gender === 'OTHER' ? ['TRANSGENDER', 'UNKNOWN'] : [gender]) };

    const conditionFields = ['medicalConditions', 'dentalConditions', 'chronicConditions', 'condition'];
    const conditions = values(req.query.condition).map(value =>
      new RegExp(`(?:^|[,;\n])\\s*${regexSource(value)}\\s*(?:$|[,;\n])`, 'i'));
    if (conditions.length) filters.push({ $or: conditionFields.map(field => ({ [field]: { $in: conditions } })) });

    const doctorIds = values(req.query.doctorId);
    if (doctorIds.length) {
      const doctorNames = values(req.query.doctorName).map(exact);
      const ids = doctorIds.flatMap(id => mongoose.isValidObjectId(id) ? [id, new mongoose.Types.ObjectId(id)] : [id]);
      filters.push({ $or: [
        ...['doctorId', 'primaryDoctorId', 'doctor._id', 'primaryDoctor._id'].map(field => ({ [field]: { $in: ids } })),
        ...['doctor', 'primaryDoctor', 'generalPractitioner', 'doctorName'].map(field => ({ [field]: { $in: [...doctorIds, ...doctorNames] } }))
      ] });
    }

    const readAge = (value) => typeof value === 'string' && /^\d+$/.test(value) && Number(value) <= 150 ? Number(value) : null;
    const minAge = readAge(req.query.minAge);
    const maxAge = readAge(req.query.maxAge);
    if (minAge !== null || maxAge !== null) {
      const now = new Date();
      const birthdayCutoff = (years) => {
        const year = now.getUTCFullYear() - years;
        const month = now.getUTCMonth();
        const day = Math.min(now.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
        return new Date(Date.UTC(year, month, day + 1));
      };
      filters.push({ $or: [
        { age: { ...(minAge !== null && { $gte: minAge }), ...(maxAge !== null && { $lte: maxAge }) } },
        { age: null, dob: { ...(maxAge !== null && { $gte: birthdayCutoff(maxAge + 1) }), ...(minAge !== null && { $lt: birthdayCutoff(minAge) }), $ne: null } },
        { age: null, dob: null }
      ] });
    }
    if (filters.length) query.$and = filters;

    const [data, count, conditionValues] = await Promise.all([
      Patient.find(query)
        .sort({ createdAt: -1, _id: -1 })
        .skip((pageNum - 1) * pageLimit)
        .limit(pageLimit),
      Patient.countDocuments(query),
      includeConditions === '1' ? Promise.all(conditionFields.map(field => Patient.distinct(field, clinic))) : null
    ]);

    return res.json({
      success: true,
      page: pageNum,
      limit: pageLimit,
      totalPages: Math.ceil(count / pageLimit),
      count,
      data,
      ...(conditionValues && { conditions: [...new Set(conditionValues.flat()
        .filter(value => typeof value === 'string')
        .flatMap(value => value.split(/[,;\n]/).map(item => item.trim()).filter(Boolean)))].sort() })
    });

  } catch (err) {
    logger.error('List Patients Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.autocomplete = async (req, res) => {
  try {
    const { term, regex, limit } = parseAutocompleteQuery(req.query);
    if (!term) return res.json({ success: true, count: 0, data: [] });

    const patients = await Patient.find({
      clinicId: req.clinicId,
      isActive: true,
      $or: [
        { firstName: regex },
        { middleName: regex },
        { lastName: regex },
        { phone: regex },
        { email: regex }
      ]
    })
      .select('title firstName middleName lastName suffix phone email')
      .sort({ firstName: 1, lastName: 1 })
      .limit(limit)
      .lean();

    const data = patients.map((patient) => ({
      id: patient._id,
      value: patient._id,
      label: [patient.title, patient.firstName, patient.middleName, patient.lastName, patient.suffix]
        .filter(Boolean)
        .join(' '),
      subtitle: patient.phone,
      phone: patient.phone,
      email: patient.email
    }));

    return res.json({ success: true, count: data.length, data });
  } catch (err) {
    logger.error('Patient autocomplete error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Get Patient By ID ────────────────────────────────────────────────────────

exports.getById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid patient ID' });
    }

    const patient = await Patient.findOne({
      _id: id,
      clinicId: req.clinicId // ✅ clinic-scoped
    });

    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient not found' });
    }

    // ✅ Fetch appointment stats for this patient
    const [total, completed, pending, cancelled, documents] = await Promise.all([
      Appointment.countDocuments({ clinicId: req.clinicId, patientId: id }),
      Appointment.countDocuments({ clinicId: req.clinicId, patientId: id, status: 'COMPLETED' }),
      Appointment.countDocuments({ clinicId: req.clinicId, patientId: id, status: 'PENDING' }),
      Appointment.countDocuments({ clinicId: req.clinicId, patientId: id, status: 'CANCELLED' }),
      Attachment.find({ clinicId: req.clinicId, recordType: 'patient', recordId: id })
        .select('originalName contentType size uploadedBy createdAt')
        .sort({ createdAt: -1, _id: -1 })
        .lean()
    ]);

    return res.json({
      success: true,
      data: {
        patient,
        documents: documents.map((document) => ({
          id: document._id,
          originalName: document.originalName,
          contentType: document.contentType,
          size: document.size,
          uploadedBy: document.uploadedBy,
          createdAt: document.createdAt,
          downloadUrl: `/api/patients/${id}/attachments/${document._id}`,
          previewUrl: `/api/patients/${id}/attachments/${document._id}/preview`
        })),
        appointmentStats: { total, completed, pending, cancelled }
      }
    });

  } catch (err) {
    logger.error('Get Patient Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Update Patient ───────────────────────────────────────────────────────────

exports.update = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid patient ID' });
    }

    // ✅ Only whitelisted, sanitized fields — clinicId can never be overwritten
    const { data: safeUpdates, error } = sanitize(pickAllowed(req.body));
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    // ✅ Validate phone if being updated
    if (safeUpdates.phone) {
      if (!PHONE_REGEX.test(safeUpdates.phone)) {
        return res.status(400).json({ success: false, message: 'Invalid phone number format' });
      }

      // ✅ Check phone not taken by another patient in same clinic
      const phoneExists = await Patient.findOne({
        clinicId: req.clinicId,
        phone: safeUpdates.phone,
        _id: { $ne: id }
      });
      if (phoneExists) {
        return res.status(409).json({ success: false, message: 'Phone already in use by another patient' });
      }
    }

    const patient = await Patient.findOneAndUpdate(
      { _id: id, clinicId: req.clinicId },
      safeUpdates,
      { returnDocument: 'after', runValidators: true }
    );

    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient not found' });
    }

    logger.info(`Patient updated: ${id} by user: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Patient updated successfully',
      data: patient
    });

  } catch (err) {
    if (err.code === 11000 && err.keyPattern?.phone) {
      return res.status(409).json({ success: false, message: 'Phone already in use by another patient' });
    }
    logger.error('Update Patient Error', { error: err.message, stack: err.stack });
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Delete Patient ───────────────────────────────────────────────────────────

exports.remove = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid patient ID' });
    }

    // ✅ Block deletion if patient has appointments
    const appointmentCount = await Appointment.countDocuments({
      clinicId: req.clinicId,
      patientId: id
    });

    if (appointmentCount > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete patient with ${appointmentCount} existing appointment(s). Consider deactivating instead.`
      });
    }

    const patient = await Patient.findOneAndDelete({
      _id: id,
      clinicId: req.clinicId
    });

    if (!patient) {
      return res.status(404).json({ success: false, message: 'Patient not found' });
    }

    await removeRecordAttachments({ clinicId: req.clinicId, recordType: 'patient', recordId: patient._id });

    logger.info(`Patient deleted: ${id} by user: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Patient deleted successfully'
    });

  } catch (err) {
    logger.error('Delete Patient Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
