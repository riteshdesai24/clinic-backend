const Treatment = require('../models/Treatment');
const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const removeRecordAttachments = require('../utils/removeRecordAttachments');
const Invoice = require('../models/Invoice');
const TreatmentType = require('../models/TreatmentType');
const mongoose = require('mongoose');
const logger = require('../utils/logger');
const { parseAutocompleteQuery } = require('../utils/autocomplete');

const resolveTreatmentMasters = async (ids, clinicId) => {
  if (!Array.isArray(ids) || ids.length > 50) {
    return { error: 'treatmentMasterIds must be an array of at most 50 IDs' };
  }
  if (ids.some(id => !mongoose.Types.ObjectId.isValid(id))) {
    return { error: 'Each treatmentMasterIds entry must be a valid ID' };
  }
  const normalizedIds = ids.map(String);
  if (new Set(normalizedIds).size !== normalizedIds.length) {
    return { error: 'Duplicate treatmentMasterIds are not allowed' };
  }
  if (!ids.length) return { treatments: [] };

  const masters = await TreatmentType.find({
    _id: { $in: ids },
    clinicId,
    status: 'ACTIVE'
  });
  const mastersById = new Map(masters.map(master => [master._id.toString(), master]));
  if (mastersById.size !== normalizedIds.length) {
    return { error: 'One or more active treatment masters were not found in this clinic', notFound: true };
  }
  return {
    treatments: normalizedIds.map(id => {
      const master = mastersById.get(id);
      return {
        treatmentMasterId: master._id,
        treatmentName: master.name,
        treatmentPrice: master.price
      };
    })
  };
};

function applyRecordedTreatmentDetails(treatments, rows) {
  if (!Array.isArray(rows)) return null;
  const byId = new Map(treatments.map(treatment => [String(treatment.treatmentMasterId), treatment]));
  const updatedIds = new Set();
  const validMoney = value => typeof value === 'number' && value >= 0 &&
    Number.isSafeInteger(Math.round(value * 100)) &&
    Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
  for (const row of rows) {
    if (!row) continue;
    const hasPricing = Object.hasOwn(row, 'treatmentPrice') || Object.hasOwn(row, 'discountAmount');
    const hasDuration = Object.hasOwn(row, 'durationMinutes');
    if (!hasPricing && !hasDuration) continue;
    const id = String(row.treatmentMasterId);
    const treatment = byId.get(id);
    if (!treatment || updatedIds.has(id)) return 'Treatment details must match a selected treatment.';
    updatedIds.add(id);
    if (hasDuration) {
      if (!Number.isSafeInteger(row.durationMinutes) || row.durationMinutes < 1) {
        return 'Enter a positive whole number of minutes for the treatment duration.';
      }
      treatment.durationMinutes = row.durationMinutes;
    }
    if (!hasPricing) continue;
    const price = row.treatmentPrice ?? treatment.treatmentPrice;
    const discount = row.discountAmount ?? 0;
    if (!validMoney(price) || !validMoney(discount) || discount > price) {
      return 'Enter a valid cost and a discount no greater than the treatment cost.';
    }
    treatment.treatmentPrice = price;
    treatment.discountAmount = discount;
  }
  return null;
}

const validateMedicines = (medicines) => {
  if (!Array.isArray(medicines)) return 'medicines must be an array';
  for (const med of medicines) {
    if (!med || typeof med !== 'object' || Array.isArray(med) || typeof med.name !== 'string' || !med.name.trim()) {
      return 'Each medicine must be an object with a non-empty name';
    }
    for (const field of ['dosage', 'frequency', 'duration']) {
      if (med[field] !== undefined && typeof med[field] !== 'string') {
        return `Medicine ${field} must be a string`;
      }
    }
  }
  return null;
};

// ─── Create Treatment ─────────────────────────────────────────────────────────

exports.create = async (req, res) => {
  try {
    const { appointmentId, treatmentMasterId, treatmentMasterIds, diagnosis, medicines, notes, followUpDate } = req.body;

    // ✅ Validate required fields
    if (!appointmentId || typeof diagnosis !== 'string' || !diagnosis.trim()) {
      return res.status(400).json({
        success: false,
        message: 'appointmentId and diagnosis are required'
      });
    }

    if (!mongoose.Types.ObjectId.isValid(appointmentId)) {
      return res.status(400).json({ success: false, message: 'Invalid appointmentId' });
    }

    // ✅ Fetch appointment — must belong to this clinic
    const appointment = await Appointment.findOne({
      _id: appointmentId,
      clinicId: req.clinicId
    });

    if (!appointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    if (appointment.status === 'CANCELLED') {
      return res.status(409).json({ success: false, message: 'Cannot record treatment for a cancelled appointment' });
    }

    if (req.user.role === 'DOCTOR' && appointment.doctorId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: 'You can only record treatment for your own appointments' });
    }

    // ✅ Prevent duplicate treatment for same appointment
    if (appointment.treatmentId) {
      return res.status(409).json({
        success: false,
        message: 'Treatment already exists for this appointment'
      });
    }

    if (treatmentMasterId !== undefined && treatmentMasterIds !== undefined) {
      return res.status(400).json({ success: false, message: 'Provide treatmentMasterId or treatmentMasterIds, not both' });
    }
    const masterIds = treatmentMasterIds !== undefined
      ? treatmentMasterIds
      : treatmentMasterId !== undefined && treatmentMasterId !== null
        ? [treatmentMasterId]
        : [];
    const resolvedMasters = await resolveTreatmentMasters(masterIds, req.clinicId);
    if (resolvedMasters.error) {
      return res.status(resolvedMasters.notFound ? 404 : 400).json({ success: false, message: resolvedMasters.error });
    }
    const recordedTreatments = resolvedMasters.treatments;
    const detailsError = applyRecordedTreatmentDetails(recordedTreatments, req.body.treatments);
    if (detailsError) return res.status(400).json({ success: false, message: detailsError });
    const primaryTreatment = recordedTreatments[0];

    // ✅ Validate medicines array if provided
    if (medicines !== undefined) {
      const medError = validateMedicines(medicines);
      if (medError) return res.status(400).json({ success: false, message: medError });
    }
    if (notes !== undefined && typeof notes !== 'string') {
      return res.status(400).json({ success: false, message: 'notes must be a string' });
    }

    // ✅ Validate followUpDate if provided
    if (followUpDate) {
      const followUp = new Date(followUpDate);
      if (isNaN(followUp.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid followUpDate format' });
      }
    }

    const treatment = await Treatment.create({
      clinicId: req.clinicId,          // ✅ from token
      appointmentId,
      patientId: appointment.patientId,      // ✅ pulled from appointment
      doctorId: appointment.doctorId,        // ✅ pulled from appointment
      treatmentMasterId: primaryTreatment?.treatmentMasterId,
      treatmentName: recordedTreatments.map(item => item.treatmentName).join(', ') || undefined,
      treatmentPrice: recordedTreatments.length && recordedTreatments.every(item => Number.isFinite(item.treatmentPrice))
        ? recordedTreatments.reduce((sum, item) => sum + item.treatmentPrice, 0)
        : undefined,
      treatments: recordedTreatments,
      diagnosis: diagnosis.trim(),
      medicines: medicines || [],
      notes: notes?.trim(),
      followUpDate: followUpDate ? new Date(followUpDate) : undefined
    });

    // Claim the appointment once so concurrent requests cannot leave multiple treatments linked.
    let linkedAppointment;
    try {
      linkedAppointment = await Appointment.findOneAndUpdate(
        {
          _id: appointmentId,
          clinicId: req.clinicId,
          doctorId: appointment.doctorId,
          patientId: appointment.patientId,
          treatmentId: null,
          status: { $ne: 'CANCELLED' }
        },
        { treatmentId: treatment._id, status: 'COMPLETED' },
        { returnDocument: 'after' }
      );
    } catch (linkError) {
      await Treatment.deleteOne({ _id: treatment._id, clinicId: req.clinicId });
      throw linkError;
    }

    if (!linkedAppointment) {
      await Treatment.deleteOne({ _id: treatment._id, clinicId: req.clinicId });
      return res.status(409).json({ success: false, message: 'Appointment already has a treatment or is cancelled' });
    }

    // ✅ Populate for response
    const populated = await Treatment.findById(treatment._id)
      .populate('treatmentMasterId', 'name description duration price')
      .populate('treatments.treatmentMasterId', 'name description duration price')
      .populate('patientId', 'title firstName middleName lastName suffix phone age gender')
      .populate('doctorId', 'staffname specialization')
      .populate('appointmentId', 'date status notes');

    logger.info(`Treatment created: ${treatment._id} for appointment: ${appointmentId}`);

    return res.status(201).json({
      success: true,
      message: 'Treatment created successfully',
      data: populated
    });

  } catch (err) {
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    logger.error('Create Treatment Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── List Treatments ──────────────────────────────────────────────────────────

exports.getAll = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      search,
      patientId,
      doctorId,
      appointmentId
    } = req.query;

    const pageNum = Math.max(parseInt(page) || 1, 1);
    const pageLimit = Math.min(Math.max(parseInt(limit) || 10, 1), 100);

    // ✅ Always scoped to clinic
    const query = { clinicId: req.clinicId };

    if (patientId) {
      if (!mongoose.Types.ObjectId.isValid(patientId)) {
        return res.status(400).json({ success: false, message: 'Invalid patientId' });
      }
      query.patientId = patientId;
    }

    if (req.user.role === 'DOCTOR') {
      query.doctorId = req.user._id;
    } else if (doctorId) {
      if (!mongoose.Types.ObjectId.isValid(doctorId)) {
        return res.status(400).json({ success: false, message: 'Invalid doctorId' });
      }
      query.doctorId = doctorId;
    }

    if (appointmentId) {
      if (!mongoose.Types.ObjectId.isValid(appointmentId)) {
        return res.status(400).json({ success: false, message: 'Invalid appointmentId' });
      }
      query.appointmentId = appointmentId;
    }

    const { term, regex } = parseAutocompleteQuery({ search });
    if (term) {
      query.$or = [
        { diagnosis: regex },
        { notes: regex }
      ];
    }

    const [data, count] = await Promise.all([
      Treatment.find(query)
        .populate('treatmentMasterId', 'name description duration price')
        .populate('treatments.treatmentMasterId', 'name description duration price')
        .populate('patientId', 'title firstName middleName lastName suffix phone age gender')
        .populate('doctorId', 'staffname specialization')
        .populate('appointmentId', 'date status notes')
        .sort({ createdAt: -1, _id: -1 })
        .skip((pageNum - 1) * pageLimit)
        .limit(pageLimit),
      Treatment.countDocuments(query)
    ]);

    return res.json({
      success: true,
      page: pageNum,
      limit: pageLimit,
      totalPages: Math.ceil(count / pageLimit),
      count,
      data
    });

  } catch (err) {
    logger.error('List Treatments Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.autocomplete = async (req, res) => {
  try {
    const { term, regex, limit } = parseAutocompleteQuery(req.query);
    if (!term) return res.json({ success: true, count: 0, data: [] });

    const filter = {
      clinicId: req.clinicId,
      ...(req.user.role === 'DOCTOR' && { doctorId: req.user._id }),
      $or: [
        { diagnosis: regex },
        { notes: regex }
      ]
    };
    const treatments = await Treatment.find(filter)
      .select('diagnosis notes patientId doctorId appointmentId')
      .populate('patientId', 'firstName middleName lastName phone')
      .populate('doctorId', 'staffname specialization')
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .lean();

    const data = treatments.map((treatment) => {
      const patientName = treatment.patientId
        ? [treatment.patientId.firstName, treatment.patientId.middleName, treatment.patientId.lastName]
          .filter(Boolean)
          .join(' ')
        : '';

      return {
        id: treatment._id,
        value: treatment._id,
        label: treatment.diagnosis,
        subtitle: patientName || treatment.notes || '',
        patientId: treatment.patientId?._id,
        doctorId: treatment.doctorId?._id,
        appointmentId: treatment.appointmentId
      };
    });

    return res.json({ success: true, count: data.length, data });
  } catch (err) {
    logger.error('Treatment autocomplete error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Get Treatments By Doctor (Dentist) ───────────────────────────────────────

exports.getByDoctor = async (req, res) => {
  try {
    const { doctorId } = req.params;
    const {
      page = 1,
      limit = 10,
      search,
      patientId,
      appointmentId
    } = req.query;

    if (!mongoose.Types.ObjectId.isValid(doctorId)) {
      return res.status(400).json({ success: false, message: 'Invalid doctorId' });
    }

    // If a doctor is requesting, ensure they only access their own records
    if (req.user.role === 'DOCTOR' && req.user._id.toString() !== doctorId) {
      return res.status(403).json({ success: false, message: 'Forbidden' });
    }

    const pageNum = Math.max(parseInt(page) || 1, 1);
    const pageLimit = Math.min(Math.max(parseInt(limit) || 10, 1), 100);

    const query = {
      clinicId: req.clinicId,
      doctorId
    };

    if (patientId) {
      if (!mongoose.Types.ObjectId.isValid(patientId)) {
        return res.status(400).json({ success: false, message: 'Invalid patientId' });
      }
      query.patientId = patientId;
    }

    if (appointmentId) {
      if (!mongoose.Types.ObjectId.isValid(appointmentId)) {
        return res.status(400).json({ success: false, message: 'Invalid appointmentId' });
      }
      query.appointmentId = appointmentId;
    }

    const { term, regex } = parseAutocompleteQuery({ search });
    if (term) {
      query.$or = [
        { diagnosis: regex },
        { notes: regex }
      ];
    }

    const [data, count] = await Promise.all([
      Treatment.find(query)
        .populate('treatmentMasterId', 'name description duration price')
        .populate('treatments.treatmentMasterId', 'name description duration price')
        .populate('patientId', 'title firstName middleName lastName suffix phone age gender')
        .populate('doctorId', 'staffname specialization')
        .populate('appointmentId', 'date status notes')
        .sort({ createdAt: -1, _id: -1 })
        .skip((pageNum - 1) * pageLimit)
        .limit(pageLimit),
      Treatment.countDocuments(query)
    ]);

    return res.json({
      success: true,
      page: pageNum,
      limit: pageLimit,
      totalPages: Math.ceil(count / pageLimit),
      count,
      data
    });

  } catch (err) {
    logger.error('Get Treatments By Doctor Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Get Treatment By ID ──────────────────────────────────────────────────────

exports.getById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid treatment ID' });
    }

    const query = {
      _id: id,
      clinicId: req.clinicId // ✅ clinic-scoped
    };
    if (req.user.role === 'DOCTOR') query.doctorId = req.user._id;

    const treatment = await Treatment.findOne(query)
      .populate('treatmentMasterId', 'name description duration price')
      .populate('treatments.treatmentMasterId', 'name description duration price')
      .populate('patientId', 'title firstName middleName lastName suffix phone age gender email address medicalHistory')
      .populate('doctorId', 'staffname specialization phone email')
      .populate('appointmentId', 'date status notes');

    if (!treatment) {
      return res.status(404).json({ success: false, message: 'Treatment not found' });
    }

    return res.json({ success: true, data: treatment });

  } catch (err) {
    logger.error('Get Treatment Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Update Treatment ─────────────────────────────────────────────────────────

exports.update = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid treatment ID' });
    }

    const { treatmentMasterId, treatmentMasterIds, treatments, diagnosis, medicines, notes, followUpDate } = req.body;
    const safeUpdates = {};

    if (treatments !== undefined) {
      return res.status(400).json({ success: false, message: 'Use treatmentMasterIds to update selected treatments' });
    }
    if (treatmentMasterId !== undefined) {
      return res.status(400).json({ success: false, message: 'Use treatmentMasterIds to update selected treatments' });
    }
    if (treatmentMasterIds !== undefined) {
      const resolvedMasters = await resolveTreatmentMasters(treatmentMasterIds, req.clinicId);
      if (resolvedMasters.error) {
        return res.status(resolvedMasters.notFound ? 404 : 400).json({ success: false, message: resolvedMasters.error });
      }
      safeUpdates.treatments = resolvedMasters.treatments;
      safeUpdates.treatmentMasterId = resolvedMasters.treatments[0]?.treatmentMasterId;
      safeUpdates.treatmentName = resolvedMasters.treatments.map(item => item.treatmentName).join(', ') || undefined;
      safeUpdates.treatmentPrice = resolvedMasters.treatments.length && resolvedMasters.treatments.every(item => Number.isFinite(item.treatmentPrice))
        ? resolvedMasters.treatments.reduce((sum, item) => sum + item.treatmentPrice, 0)
        : undefined;
    }

    if (medicines !== undefined) {
      const medError = validateMedicines(medicines);
      if (medError) return res.status(400).json({ success: false, message: medError });
      safeUpdates.medicines = medicines;
    }

    if (followUpDate !== undefined) {
      if (followUpDate === null || followUpDate === '') {
        safeUpdates.followUpDate = null;
      } else {
        const followUp = new Date(followUpDate);
        if (isNaN(followUp.getTime())) {
          return res.status(400).json({ success: false, message: 'Invalid followUpDate format' });
        }
        safeUpdates.followUpDate = followUp;
      }
    }

    if (diagnosis !== undefined) {
      if (typeof diagnosis !== 'string' || !diagnosis.trim()) {
        return res.status(400).json({ success: false, message: 'diagnosis must be a non-empty string' });
      }
      safeUpdates.diagnosis = diagnosis.trim();
    }
    if (notes !== undefined) {
      if (typeof notes !== 'string') {
        return res.status(400).json({ success: false, message: 'notes must be a string' });
      }
      safeUpdates.notes = notes.trim();
    }

    const updateQuery = { _id: id, clinicId: req.clinicId };
    if (req.user.role === 'DOCTOR') updateQuery.doctorId = req.user._id;

    const treatment = await Treatment.findOneAndUpdate(
      updateQuery,
      safeUpdates,
      { returnDocument: 'after', runValidators: true }
    )
      .populate('treatmentMasterId', 'name description duration price')
      .populate('treatments.treatmentMasterId', 'name description duration price')
      .populate('patientId', 'title firstName middleName lastName suffix phone age gender')
      .populate('doctorId', 'staffname specialization')
      .populate('appointmentId', 'date status notes');

    if (!treatment) {
      return res.status(404).json({ success: false, message: 'Treatment not found' });
    }

    logger.info(`Treatment updated: ${id} by user: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Treatment updated successfully',
      data: treatment
    });

  } catch (err) {
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    logger.error('Update Treatment Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Delete Treatment ─────────────────────────────────────────────────────────

exports.remove = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid treatment ID' });
    }

    const deleteQuery = { _id: id, clinicId: req.clinicId };
    if (req.user.role === 'DOCTOR') deleteQuery.doctorId = req.user._id;
    const treatment = await Treatment.findOne(deleteQuery);

    if (!treatment) {
      return res.status(404).json({ success: false, message: 'Treatment not found' });
    }

    const invoiceExists = await Invoice.exists({
      clinicId: req.clinicId,
      $or: [
        { treatmentId: treatment._id },
        { appointmentId: treatment.appointmentId }
      ]
    });
    if (invoiceExists) {
      return res.status(409).json({ success: false, message: 'Cannot delete a treatment with an invoice' });
    }

    await Treatment.deleteOne({ _id: treatment._id, clinicId: req.clinicId });

    await removeRecordAttachments({
      clinicId: req.clinicId,
      recordType: 'treatment',
      recordId: treatment._id
    });

    // ✅ Unlink treatment from appointment and revert status
    await Appointment.findOneAndUpdate({ _id: treatment.appointmentId, clinicId: req.clinicId }, {
      treatmentId: null,
      status: 'CONFIRMED'
    });

    logger.info(`Treatment deleted: ${id} by user: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Treatment deleted successfully'
    });

  } catch (err) {
    logger.error('Delete Treatment Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
