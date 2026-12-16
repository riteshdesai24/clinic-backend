const { parseAutocompleteQuery } = require('../utils/autocomplete');
const { isClinicAdminRole } = require('../utils/clinicAdminRoles');
const Appointment = require('../models/Appointment');
const TreatmentCategory = require('../models/TreatmentCategory');
const Patient = require('../models/Patient');
const User = require('../models/User');
const mongoose = require('mongoose');
const logger = require('../utils/logger');
const twilio = require('twilio');

// Keep the populated patient object for existing clients, and expose a flat
// patientName field for calendar and list views that need a simple label.
const withPatientName = (appointment) => {
  if (!appointment) return appointment;
  const data = typeof appointment.toObject === 'function'
    ? appointment.toObject()
    : { ...appointment };
  data.patientName = data.patientId && typeof data.patientId === 'object'
    ? data.patientId.name || null
    : null;
  return data;
};

const validPeriods = ['week', 'month'];
const periodStart = (period, now = new Date()) => {
  if (period === 'week') {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
    return start;
  }
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
};
const periodEnd = (period, start) => {
  const end = new Date(start);
  if (period === 'week') {
    end.setUTCDate(end.getUTCDate() + 7);
  } else {
    end.setUTCMonth(end.getUTCMonth() + 1);
  }
  end.setUTCMilliseconds(end.getUTCMilliseconds() - 1);
  return end;
};

// ─── Twilio WhatsApp setup ─────────────────────────────────────────────────
// Add to your .env:
//   TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
//   TWILIO_AUTH_TOKEN=your_auth_token
//   TWILIO_WHATSAPP_FROM=whatsapp:+14155238886   (Twilio sandbox number)
const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

async function sendWhatsApp(to, body) {
  if (!to || !process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN || !process.env.TWILIO_WHATSAPP_FROM) return;
  try {
    // 'to' must be in E.164 format, e.g. "+919876543210"
    await twilioClient.messages.create({
      from: process.env.TWILIO_WHATSAPP_FROM,
      to: `whatsapp:${to}`,
      body
    });
    logger.info('WhatsApp sent');
  } catch (err) {
    // Don't fail the request if WhatsApp fails
    logger.error('WhatsApp send failed', { code: err.code });
  }
}

// ─── Create Appointment ────────────────────────────────────────────────────

function findTreatmentCategory(id, clinicId) {
  if (!mongoose.isValidObjectId(id)) return null;
  return TreatmentCategory.findOne({ _id: id, clinicId }).select('setAppointmentDuration durationMinutes');
}

exports.create = async (req, res) => {
  try {
    const { doctorId, patientId, date, time, notes, status, durationMinutes, reason, type, waitlist, treatmentCategoryId } = req.body;

    // ✅ Validate required fields
    if (!doctorId || !patientId || !date || !time) {
      return res.status(400).json({
        success: false,
        message: 'doctorId, patientId, date and time are required'
      });
    }

    // ✅ Validate ObjectIds
    if (!mongoose.Types.ObjectId.isValid(doctorId))
      return res.status(400).json({ success: false, message: 'Invalid doctorId' });
    if (!mongoose.Types.ObjectId.isValid(patientId))
      return res.status(400).json({ success: false, message: 'Invalid patientId' });

    // ✅ Validate date
    const appointmentDate = new Date(date);
    if (isNaN(appointmentDate.getTime()))
      return res.status(400).json({ success: false, message: 'Invalid date format' });

    // ✅ Validate time format HH:MM
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
      return res.status(400).json({ success: false, message: 'Time must be a valid 24-hour time in HH:MM format' });
    if (notes !== undefined && typeof notes !== 'string')
      return res.status(400).json({ success: false, message: 'notes must be a string' });
    if (reason !== undefined && typeof reason !== 'string')
      return res.status(400).json({ success: false, message: 'reason must be a string' });
    if (type !== undefined && typeof type !== 'string')
      return res.status(400).json({ success: false, message: 'type must be a string' });

    const requestedStatus = String(status || 'PENDING').trim().toUpperCase();
    const isWaitlist = requestedStatus === 'WL';
    const appointmentStatus = ({ PE: 'PENDING', CF: 'CONFIRMED', WL: 'PENDING' })[requestedStatus] || requestedStatus;
    if (!['PENDING', 'CONFIRMED'].includes(appointmentStatus)) {
      return res.status(400).json({ success: false, message: 'New appointments must be PENDING or CONFIRMED' });
    }

    const category = treatmentCategoryId == null ? null : await findTreatmentCategory(treatmentCategoryId, req.clinicId);
    if (treatmentCategoryId != null && !category) {
      return res.status(400).json({ success: false, message: 'Select a treatment category from this clinic.' });
    }
    const parsedDuration = durationMinutes === '' || durationMinutes === undefined
      ? (category?.setAppointmentDuration ? category.durationMinutes : undefined)
      : Number(durationMinutes);
    if (parsedDuration !== undefined && (!Number.isInteger(parsedDuration) || parsedDuration < 1)) {
      return res.status(400).json({ success: false, message: 'durationMinutes must be a positive integer' });
    }

    // ✅ Verify doctor belongs to this clinic
    const doctor = await User.findOne({
      _id: doctorId,
      clinicId: req.clinicId,
      role: { $in: ['DOCTOR', 'ADMIN', 'ADMIN_DOCTOR'] },
      isActive: true
    });
    if (!doctor)
      return res.status(404).json({ success: false, message: 'Doctor not found in this clinic' });

    // ✅ Verify patient belongs to this clinic
    const patient = await Patient.findOne({
      _id: patientId,
      clinicId: req.clinicId,
      isActive: true
    });
    if (!patient)
      return res.status(404).json({ success: false, message: 'Patient not found in this clinic' });

    // ✅ Conflict check: same doctor, same date+time, not cancelled
    const conflict = await Appointment.findOne({
      clinicId: req.clinicId,
      doctorId,
      date: appointmentDate,
      time,
      status: { $nin: ['CANCELLED'] }
    });
    if (conflict)
      return res.status(409).json({
        success: false,
        message: 'Doctor already has an appointment at this date and time'
      });

    const appointment = await Appointment.create({
      clinicId: req.clinicId,
      doctorId,
      patientId,
      date: appointmentDate,
      time,
      notes: notes?.trim(),
      status: appointmentStatus,
      ...(category && { treatmentCategoryId: category._id }),
      ...(parsedDuration !== undefined && { durationMinutes: parsedDuration }),
      ...(reason !== undefined && { reason: String(reason).trim() }),
      ...(type !== undefined && { type: String(type).trim() }),
      waitlist: isWaitlist || waitlist === true || waitlist === 'true'
    });

    const populated = await Appointment.findById(appointment._id)
      .populate('doctorId', 'staffname specialization phone')
      .populate('patientId', 'title firstName middleName lastName suffix phone');

    logger.info(`Appointment created: ${appointment._id} for clinic: ${req.clinicId}`);

    // ✅ Send WhatsApp to patient and doctor
    const dateStr = appointmentDate.toDateString();
    const patientMsg =
      `Hello ${populated.patientId.name}, your appointment with Dr. ${populated.doctorId.staffname}` +
      ` is ${isWaitlist ? 'waitlisted' : appointmentStatus.toLowerCase()} on ${dateStr} at ${time}. Please arrive 10 minutes early.`;

    const doctorMsg =
      `Hello Dr. ${populated.doctorId.staffname}, you have a new appointment with patient` +
      ` ${populated.patientId.name} on ${dateStr} at ${time}.`;

    await Promise.all([
      sendWhatsApp(populated.patientId.phone, patientMsg),
      sendWhatsApp(populated.doctorId.phone, doctorMsg)
    ]);

    return res.status(201).json({
      success: true,
      message: 'Appointment created successfully',
      data: withPatientName(populated)
    });

  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: 'Doctor already booked for this slot' });
    if (err.name === 'ValidationError') return res.status(400).json({ success: false, message: 'Invalid appointment fields' });
    logger.error('Create Appointment Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── List Appointments ─────────────────────────────────────────────────────

exports.getAll = async (req, res) => {
  try {
    const { page = 1, limit = 10, search, date, doctorId, patientId, status } = req.query;

    const pageNum = Math.max(parseInt(page) || 1, 1);
    const pageLimit = Math.min(Math.max(parseInt(limit) || 10, 1), 100);
    const period = req.query.period === undefined ? undefined : String(req.query.period).toLowerCase();
    if (period && !validPeriods.includes(period)) {
      return res.status(400).json({ success: false, message: 'period must be week or month' });
    }
    if (period && date) {
      return res.status(400).json({ success: false, message: 'Use either period or date, not both' });
    }

    const query = { clinicId: req.clinicId };

    if (req.user.role === 'DOCTOR') {
      query.doctorId = req.user._id;
    } else if (doctorId) {
      if (!mongoose.Types.ObjectId.isValid(doctorId))
        return res.status(400).json({ success: false, message: 'Invalid doctorId' });
      query.doctorId = doctorId;
    }

    if (patientId) {
      if (!mongoose.Types.ObjectId.isValid(patientId))
        return res.status(400).json({ success: false, message: 'Invalid patientId' });
      query.patientId = patientId;
    }

    if (status) {
      const validStatuses = ['PENDING', 'CONFIRMED', 'COMPLETED', 'CANCELLED'];
      const requestedStatus = String(status).trim().toUpperCase();
      const normalizedStatus = ({ PE: 'PENDING', CF: 'CONFIRMED' })[requestedStatus] || requestedStatus;
      if (requestedStatus === 'WL') {
        query.waitlist = true;
      } else if (requestedStatus === 'PE') {
        query.status = 'PENDING';
        query.waitlist = { $ne: true };
      } else if (!validStatuses.includes(normalizedStatus)) {
        return res.status(400).json({ success: false, message: 'Invalid status value' });
      } else {
        query.status = normalizedStatus;
      }
    }

    let from;
    let to;
    if (period) {
      from = periodStart(period);
      to = periodEnd(period, from);
      query.date = { $gte: from, $lte: to };
    } else if (date) {
      if (typeof date !== 'string') {
        return res.status(400).json({ success: false, message: 'Invalid date format' });
      }
      const parsedDate = new Date(date);
      if (isNaN(parsedDate.getTime()))
        return res.status(400).json({ success: false, message: 'Invalid date format' });
      const dayStart = new Date(Date.UTC(parsedDate.getUTCFullYear(), parsedDate.getUTCMonth(), parsedDate.getUTCDate()));
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000 - 1);
      query.date = {
        $gte: dayStart,
        $lte: dayEnd
      };
    }

    const filters = [];
    if (req.query.tab === 'UPCOMING') {
      const startOfDay = new Date();
      startOfDay.setUTCHours(0, 0, 0, 0);
      filters.push({ status: { $in: ['PENDING', 'CONFIRMED'] }, date: { $gte: startOfDay } });
    }
    const statusFilters = typeof req.query.filterStatuses === 'string' ? req.query.filterStatuses.split(',') : [];
    const statusOptions = {
      PE: { status: 'PENDING', waitlist: { $ne: true } },
      CF: { status: 'CONFIRMED', waitlist: { $ne: true } },
      WL: { waitlist: true },
      COMPLETED: { status: 'COMPLETED', waitlist: { $ne: true } },
      CANCELLED: { status: 'CANCELLED', waitlist: { $ne: true } }
    };
    if (statusFilters.length) {
      if (statusFilters.some(value => !Object.hasOwn(statusOptions, value))) {
        return res.status(400).json({ success: false, message: 'Invalid appointment filter status' });
      }
      filters.push({ $or: statusFilters.map(value => statusOptions[value]) });
    }
    const { term, regex } = parseAutocompleteQuery({ search });
    if (term) {
      const [patients, doctors] = await Promise.all([
        Patient.distinct('_id', { clinicId: req.clinicId, $or: [
          { firstName: regex }, { lastName: regex },
          { $expr: { $regexMatch: { input: { $concat: [{ $ifNull: ['$firstName', ''] }, ' ', { $ifNull: ['$lastName', ''] }] }, regex: regex.source, options: 'i' } } }
        ] }),
        User.distinct('_id', { clinicId: req.clinicId, staffname: regex })
      ]);
      filters.push({ $or: [{ status: regex }, { notes: regex }, { patientId: { $in: patients } }, { doctorId: { $in: doctors } }] });
    }
    if (filters.length) query.$and = filters;

    const [data, count] = await Promise.all([
      Appointment.find(query)
        .populate('doctorId', 'staffname specialization')
        .populate('patientId', 'firstName middleName lastName phone age gender')
        .populate('treatmentId', 'diagnosis medicines')
        .sort({ createdAt: -1, _id: -1 })
        .skip((pageNum - 1) * pageLimit)
        .limit(pageLimit),
      Appointment.countDocuments(query)
    ]);

    return res.json({
      success: true,
      page: pageNum,
      limit: pageLimit,
      totalPages: Math.ceil(count / pageLimit),
      count,
      ...(period && { period: period.toUpperCase(), from, to }),
      data: data.map(withPatientName)
    });

  } catch (err) {
    logger.error('List Appointments Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Get Appointment By ID ─────────────────────────────────────────────────

exports.getById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id))
      return res.status(400).json({ success: false, message: 'Invalid appointment ID' });

    const query = {
      _id: id,
      clinicId: req.clinicId
    };
    if (req.user.role === 'DOCTOR') query.doctorId = req.user._id;

    const appointment = await Appointment.findOne(query)
      .populate('doctorId', 'staffname specialization phone email')
      .populate('patientId', 'title firstName middleName lastName suffix phone age gender email address medicalHistory')
      .populate({
        path: 'treatmentId',
        populate: { path: 'doctorId', select: 'staffname specialization' }
      });

    if (!appointment)
      return res.status(404).json({ success: false, message: 'Appointment not found' });

    return res.json({ success: true, data: withPatientName(appointment) });

  } catch (err) {
    logger.error('Get Appointment Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Update Appointment ────────────────────────────────────────────────────

exports.update = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id))
      return res.status(400).json({ success: false, message: 'Invalid appointment ID' });

    // ✅ Strip fields that must never be changed via this endpoint
    const allowed = ['doctorId', 'patientId', 'date', 'time', 'notes', 'status', 'durationMinutes',
      'reason', 'type', 'waitlist', 'treatmentCategoryId'];
    const safeUpdates = Object.fromEntries(allowed.filter(key => Object.hasOwn(req.body, key))
      .map(key => [key, req.body[key]]));

    const existingQuery = { _id: id, clinicId: req.clinicId };
    if (req.user.role === 'DOCTOR') existingQuery.doctorId = req.user._id;
    const existingAppointment = await Appointment.findOne(existingQuery);
    if (!existingAppointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    if (req.user.role === 'DOCTOR' && safeUpdates.doctorId !== undefined && String(safeUpdates.doctorId) !== String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'Doctors cannot reassign appointments to another doctor' });
    }

    for (const textField of ['notes', 'reason', 'type']) {
      if (Object.hasOwn(safeUpdates, textField) && safeUpdates[textField] !== undefined && typeof safeUpdates[textField] !== 'string') {
        return res.status(400).json({ success: false, message: `${textField} must be a string` });
      }
      if (typeof safeUpdates[textField] === 'string') safeUpdates[textField] = safeUpdates[textField].trim();
    }

    if (safeUpdates.treatmentCategoryId === '') safeUpdates.treatmentCategoryId = null;
    if (safeUpdates.treatmentCategoryId != null) {
      const category = await findTreatmentCategory(safeUpdates.treatmentCategoryId, req.clinicId);
      if (!category) return res.status(400).json({ success: false, message: 'Select a treatment category from this clinic.' });
      if (String(existingAppointment.treatmentCategoryId) !== String(category._id) &&
          safeUpdates.durationMinutes === undefined && category.setAppointmentDuration) {
        safeUpdates.durationMinutes = category.durationMinutes;
      }
    }

    if (Object.hasOwn(safeUpdates, 'durationMinutes')) {
      if (safeUpdates.durationMinutes === '' || safeUpdates.durationMinutes === null) {
        safeUpdates.durationMinutes = null;
      } else {
        const parsedDuration = Number(safeUpdates.durationMinutes);
        if (!Number.isInteger(parsedDuration) || parsedDuration < 1) {
          return res.status(400).json({ success: false, message: 'durationMinutes must be a positive integer' });
        }
        safeUpdates.durationMinutes = parsedDuration;
      }
    }

    if (safeUpdates.doctorId) {
      if (!mongoose.Types.ObjectId.isValid(safeUpdates.doctorId)) {
        return res.status(400).json({ success: false, message: 'Invalid doctorId' });
      }
      const doctor = await User.findOne({
        _id: safeUpdates.doctorId,
        clinicId: req.clinicId,
        role: { $in: ['DOCTOR', 'ADMIN', 'ADMIN_DOCTOR'] },
        isActive: true
      }).select('_id');
      if (!doctor) return res.status(404).json({ success: false, message: 'Doctor not found in this clinic' });
      if (existingAppointment.treatmentId && doctor._id.toString() !== existingAppointment.doctorId.toString()) {
        return res.status(409).json({ success: false, message: 'Cannot reassign an appointment after treatment is recorded' });
      }
    }

    if (safeUpdates.patientId) {
      if (!mongoose.Types.ObjectId.isValid(safeUpdates.patientId)) {
        return res.status(400).json({ success: false, message: 'Invalid patientId' });
      }
      const patient = await Patient.findOne({ _id: safeUpdates.patientId, clinicId: req.clinicId, isActive: true }).select('_id');
      if (!patient) return res.status(404).json({ success: false, message: 'Patient not found in this clinic' });
      if (existingAppointment.treatmentId && patient._id.toString() !== existingAppointment.patientId.toString()) {
        return res.status(409).json({ success: false, message: 'Cannot reassign an appointment after treatment is recorded' });
      }
    }

    // ✅ Prevent direct CANCELLED via update — use DELETE /id instead
    if (safeUpdates.status) {
      const validStatuses = ['PENDING', 'CONFIRMED', 'COMPLETED'];
      const requestedStatus = String(safeUpdates.status).trim().toUpperCase();
      if (requestedStatus === 'WL') {
        safeUpdates.status = 'PENDING';
        safeUpdates.waitlist = true;
      } else {
        safeUpdates.status = ({ PE: 'PENDING', CF: 'CONFIRMED', CO: 'COMPLETED' })[requestedStatus] || requestedStatus;
        if (requestedStatus === 'PE' || requestedStatus === 'CF') safeUpdates.waitlist = false;
      }
      if (!validStatuses.includes(safeUpdates.status))
        return res.status(400).json({
          success: false,
          message: 'Use DELETE /:id to cancel. Valid update statuses: PENDING, CONFIRMED, COMPLETED'
        });
      if (existingAppointment.treatmentId && safeUpdates.status !== 'COMPLETED') {
        return res.status(409).json({ success: false, message: 'Cannot change status after treatment is recorded' });
      }
    }

    if (safeUpdates.date) {
      const parsedDate = new Date(safeUpdates.date);
      if (isNaN(parsedDate.getTime()))
        return res.status(400).json({ success: false, message: 'Invalid date format' });
      safeUpdates.date = parsedDate;
    }

    if (safeUpdates.time !== undefined && (typeof safeUpdates.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(safeUpdates.time)))
      return res.status(400).json({ success: false, message: 'Time must be a valid 24-hour time in HH:MM format' });

    if (safeUpdates.doctorId && !mongoose.Types.ObjectId.isValid(safeUpdates.doctorId))
      return res.status(400).json({ success: false, message: 'Invalid doctorId' });

    // ✅ If date or time is being changed, re-check for conflicts
    if (safeUpdates.date || safeUpdates.time || safeUpdates.doctorId || safeUpdates.status) {
      const checkDate = safeUpdates.date || existingAppointment.date;
      const checkTime = safeUpdates.time || existingAppointment.time;
      const checkDoctor = safeUpdates.doctorId || existingAppointment.doctorId;

      const conflict = await Appointment.findOne({
        _id: { $ne: id },
        clinicId: req.clinicId,
        doctorId: checkDoctor,
        date: checkDate,
        time: checkTime,
        status: { $nin: ['CANCELLED'] }
      });
      if (conflict)
        return res.status(409).json({
          success: false,
          message: 'Doctor already has an appointment at this date and time'
        });
    }

    const appointment = await Appointment.findOneAndUpdate(
      { _id: id, clinicId: req.clinicId },
      safeUpdates,
      { returnDocument: 'after', runValidators: true }
    )
      .populate('doctorId', 'staffname specialization')
      .populate('patientId', 'title firstName middleName lastName suffix phone');

    if (!appointment)
      return res.status(404).json({ success: false, message: 'Appointment not found' });

    logger.info(`Appointment updated: ${id} by user: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Appointment updated successfully',
      data: withPatientName(appointment)
    });

  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: 'Doctor already booked for this slot' });
    if (err.name === 'ValidationError' || err.name === 'CastError') return res.status(400).json({ success: false, message: 'Invalid appointment fields' });
    logger.error('Update Appointment Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Soft Delete (Cancel) Appointment ─────────────────────────────────────

exports.remove = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id))
      return res.status(400).json({ success: false, message: 'Invalid appointment ID' });

    // ✅ Reason is required
    if (typeof reason !== 'string' || !reason.trim())
      return res.status(400).json({
        success: false,
        message: 'Cancellation reason is required'
      });

    const appointment = await Appointment.findOneAndUpdate(
      {
        _id: id,
        clinicId: req.clinicId,
        status: { $nin: ['CANCELLED', 'COMPLETED'] },
        treatmentId: null
      },
      {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: req.user._id,
        cancellationReason: reason.trim()   // ✅ save reason
      },
      { returnDocument: 'after' }
    )
      .populate('doctorId', 'staffname phone')
      .populate('patientId', 'title firstName middleName lastName suffix phone');

    if (!appointment)
      return res.status(404).json({
        success: false,
        message: 'Appointment not found or already cancelled'
      });

    logger.info(`Appointment cancelled: ${id} | Reason: ${reason.trim()} | By: ${req.user._id}`);

    const dateStr = new Date(appointment.date).toDateString();

    await Promise.all([
      sendWhatsApp(
        appointment.patientId?.phone,
        `Hello ${appointment.patientId?.name || 'Patient'}, your appointment with Dr. ${appointment.doctorId?.staffname || 'Doctor'}` +
        ` on ${dateStr} at ${appointment.time} has been cancelled.\nReason: ${reason.trim()}\nPlease contact the clinic to reschedule.`
      ),
      sendWhatsApp(
        appointment.doctorId?.phone,
        `Hello Dr. ${appointment.doctorId?.staffname || 'Doctor'}, the appointment with patient` +
        ` ${appointment.patientId?.name || 'Patient'} on ${dateStr} at ${appointment.time} has been cancelled.\nReason: ${reason.trim()}`
      )
    ]);

    return res.json({
      success: true,
      message: 'Appointment cancelled successfully',
      data: withPatientName(appointment)
    });

  } catch (err) {
    logger.error('Cancel Appointment Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Calendar View ─────────────────────────────────────────────────────────
// GET /api/appointments/calendar?year=2025&month=6
// - DOCTOR  → sees only their own appointments
// - ADMIN   → sees all clinic appointments, optionally filter by ?doctorId=

exports.getCalendar = async (req, res) => {
  try {
    const { year, month, doctorId } = req.query;

    // ✅ Validate year & month
    const y = parseInt(year);
    const m = parseInt(month); // 1-based (1 = Jan, 12 = Dec)

    if (!y || !m || m < 1 || m > 12 || y < 2000 || y > 2100)
      return res.status(400).json({ success: false, message: 'Valid year and month (1-12) are required' });

    // ✅ Build date range for the whole month (UTC)
    const from = new Date(Date.UTC(y, m - 1, 1));           // 1st of month 00:00 UTC
    const to   = new Date(Date.UTC(y, m, 1));               // 1st of next month 00:00 UTC

    // ✅ Base query — always clinic-scoped
    const query = {
      clinicId: req.clinicId,
      date: { $gte: from, $lt: to }
    };

    if (req.user.role === 'DOCTOR') {
      // Doctors only see their own appointments — ignore any doctorId param
      query.doctorId = req.user._id;
    } else if (isClinicAdminRole(req.user.role) && doctorId) {
      // Admin can optionally filter by a specific doctor
      if (!mongoose.Types.ObjectId.isValid(doctorId))
        return res.status(400).json({ success: false, message: 'Invalid doctorId' });
      query.doctorId = doctorId;
    }
    // If ADMIN with no doctorId filter → fetch all clinic appointments

    const appointments = await Appointment.find(query)
      .populate('doctorId', 'staffname specialization')
      .populate('patientId', 'title firstName middleName lastName suffix phone age gender')
      .sort({ date: 1, time: 1 })
      .lean();

    // ✅ Group by "YYYY-MM-DD" for easy calendar consumption
    const grouped = {};
    for (const appt of appointments) {
      // Use UTC date to avoid timezone shifts on the key
      const d = new Date(appt.date);
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(withPatientName(appt));
    }

    return res.json({
      success: true,
      year: y,
      month: m,
      data: grouped         // { "2025-06-15": [ ...appointments ] }
    });

  } catch (err) {
    logger.error('Calendar Appointments Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
