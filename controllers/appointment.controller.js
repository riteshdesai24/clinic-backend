const { parseAutocompleteQuery } = require('../utils/autocomplete');
const { isClinicFounderRole } = require('../utils/clinicFounderRoles');
const Appointment = require('../models/Appointment');
const TreatmentCategory = require('../models/TreatmentCategory');
const Patient = require('../models/Patient');
const User = require('../models/User');
const { validId } = require('../db/id');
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
async function sendWhatsApp(to, body) {
  if (!to || !process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN || !process.env.TWILIO_WHATSAPP_FROM) return;
  try {
    const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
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

function findTreatmentCategory(id, owner_id) {
  if (!validId(id)) return null;
  return TreatmentCategory.findOne({ _id: id, owner_id }).select('setAppointmentDuration durationMinutes');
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

    // ✅ Validate IDs
    if (!validId(doctorId))
      return res.status(400).json({ success: false, message: 'Invalid doctorId' });
    if (!validId(patientId))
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

    const category = treatmentCategoryId == null ? null : await findTreatmentCategory(treatmentCategoryId, req.owner_id);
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
      owner_id: req.owner_id,
      role: { IN: ['Doctor', 'Owner', 'Owner and Doctor'] },
      isActive: true
    });
    if (!doctor)
      return res.status(404).json({ success: false, message: 'Doctor not found in this clinic' });

    // ✅ Verify patient belongs to this clinic
    const patient = await Patient.findOne({
      _id: patientId,
      owner_id: req.owner_id,
      isActive: true
    });
    if (!patient)
      return res.status(404).json({ success: false, message: 'Patient not found in this clinic' });

    // ✅ Conflict check: same doctor, same date+time, not cancelled
    const conflict = await Appointment.findOne({
      owner_id: req.owner_id,
      doctorId,
      date: appointmentDate,
      time,
      status: { NOT_IN: ['CANCELLED'] }
    });
    if (conflict)
      return res.status(409).json({
        success: false,
        message: 'Doctor already has an appointment at this date and time'
      });

    const appointment = await Appointment.create({
      enteredBy: req.user._id,
      owner_id: req.owner_id,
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
      .include('doctorId', 'staffname specialization phone')
      .include('patientId', 'title firstName middleName lastName suffix phone');

    logger.info(`Appointment created: ${appointment._id} for clinic: ${req.owner_id}`);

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

    const query = { owner_id: req.owner_id };

    if (req.user.role === 'Doctor') {
      query.doctorId = req.user._id;
    } else if (doctorId) {
      if (!validId(doctorId))
        return res.status(400).json({ success: false, message: 'Invalid doctorId' });
      query.doctorId = doctorId;
    }

    if (patientId) {
      if (!validId(patientId))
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
        query.waitlist = { NE: true };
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
      query.date = { GTE: from, LTE: to };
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
        GTE: dayStart,
        LTE: dayEnd
      };
    }

    const filters = [];
    if (req.query.tab === 'UPCOMING') {
      const startOfDay = new Date();
      startOfDay.setUTCHours(0, 0, 0, 0);
      filters.push({ status: { IN: ['PENDING', 'CONFIRMED'] }, date: { GTE: startOfDay } });
    }
    const statusFilters = typeof req.query.filterStatuses === 'string' ? req.query.filterStatuses.split(',') : [];
    const statusOptions = {
      PE: { status: 'PENDING', waitlist: { NE: true } },
      CF: { status: 'CONFIRMED', waitlist: { NE: true } },
      WL: { waitlist: true },
      COMPLETED: { status: 'COMPLETED', waitlist: { NE: true } },
      CANCELLED: { status: 'CANCELLED', waitlist: { NE: true } }
    };
    if (statusFilters.length) {
      if (statusFilters.some(value => !Object.hasOwn(statusOptions, value))) {
        return res.status(400).json({ success: false, message: 'Invalid appointment filter status' });
      }
      filters.push({ OR: statusFilters.map(value => statusOptions[value]) });
    }
    const { term, regex } = parseAutocompleteQuery({ search });
    if (term) {
      const [patients, doctors] = await Promise.all([
        Patient.distinct('_id', { owner_id: req.owner_id, OR: [
          { firstName: regex }, { lastName: regex },
          { EXPR: { fullName: regex.source } }
        ] }),
        User.distinct('_id', { owner_id: req.owner_id, staffname: regex })
      ]);
      filters.push({ OR: [{ status: regex }, { notes: regex }, { patientId: { IN: patients } }, { doctorId: { IN: doctors } }] });
    }
    if (filters.length) query.AND = filters;

    const [data, count] = await Promise.all([
      Appointment.find(query)
        .include('doctorId', 'staffname specialization')
        .include('patientId', 'firstName middleName lastName phone age gender')
        .include('treatmentId', 'diagnosis medicines')
        .sort({ createdAt: -1, _id: -1 })
        .skip((pageNum - 1) * pageLimit)
        .limit(pageLimit),
      Appointment.count(query)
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

    if (!validId(id))
      return res.status(400).json({ success: false, message: 'Invalid appointment ID' });

    const query = {
      _id: id,
      owner_id: req.owner_id
    };
    if (req.user.role === 'Doctor') query.doctorId = req.user._id;

    const appointment = await Appointment.findOne(query)
      .include('doctorId', 'staffname specialization phone email')
      .include('patientId', 'title firstName middleName lastName suffix phone age gender email address medicalHistory')
      .include({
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

    if (!validId(id))
      return res.status(400).json({ success: false, message: 'Invalid appointment ID' });

    if (req.user.role === 'Doctor' || (req.user.role==='Owner and Doctor' && String(req.body.status).toUpperCase()==='COMPLETED')) {
      if(Object.keys(req.body).length!==1 || String(req.body.status).toUpperCase()!=='COMPLETED')
        return res.status(403).json({success:false,message:'Completion must be a separate operation'});
      const assigned={_id:id,owner_id:req.owner_id,doctorId:req.user._id};
      const result=await Appointment.findOneAndUpdate({...assigned,status:{IN:['PENDING','CONFIRMED']}},
        {SET:{status:'COMPLETED'}},{returnDocument:'after'});
      if(result) return res.json({success:true,data:result});
      if(!await Appointment.exists(assigned))return res.status(404).json({success:false,message:'Appointment not found'});
      return res.status(409).json({success:false,message:'Appointment is already closed'});
    }
    // ✅ Strip fields that must never be changed via this endpoint
    const allowed = ['doctorId', 'patientId', 'date', 'time', 'notes', 'status', 'durationMinutes',
      'reason', 'type', 'waitlist', 'treatmentCategoryId'];
    const safeUpdates = Object.fromEntries(allowed.filter(key => Object.hasOwn(req.body, key))
      .map(key => [key, req.body[key]]));

    const existingQuery = { _id: id, owner_id: req.owner_id };
    if (req.user.role === 'Doctor') existingQuery.doctorId = req.user._id;
    const existingAppointment = await Appointment.findOne(existingQuery);
    if (!existingAppointment) {
      return res.status(404).json({ success: false, message: 'Appointment not found' });
    }

    if (req.user.role === 'Doctor' && safeUpdates.doctorId !== undefined && String(safeUpdates.doctorId) !== String(req.user._id)) {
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
      const category = await findTreatmentCategory(safeUpdates.treatmentCategoryId, req.owner_id);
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
      if (!validId(safeUpdates.doctorId)) {
        return res.status(400).json({ success: false, message: 'Invalid doctorId' });
      }
      const doctor = await User.findOne({
        _id: safeUpdates.doctorId,
        owner_id: req.owner_id,
        role: { IN: ['Doctor', 'Owner', 'Owner and Doctor'] },
        isActive: true
      }).select('_id');
      if (!doctor) return res.status(404).json({ success: false, message: 'Doctor not found in this clinic' });
      if (existingAppointment.treatmentId && doctor._id.toString() !== existingAppointment.doctorId.toString()) {
        return res.status(409).json({ success: false, message: 'Cannot reassign an appointment after treatment is recorded' });
      }
    }

    if (safeUpdates.patientId) {
      if (!validId(safeUpdates.patientId)) {
        return res.status(400).json({ success: false, message: 'Invalid patientId' });
      }
      const patient = await Patient.findOne({ _id: safeUpdates.patientId, owner_id: req.owner_id, isActive: true }).select('_id');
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
      if(safeUpdates.status==='COMPLETED') return res.status(403).json({success:false,message:'Assigned clinician required'});
      if(['CANCELLED','COMPLETED'].includes(existingAppointment.status))return res.status(409).json({success:false,message:'Appointment is closed'});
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

    if (safeUpdates.doctorId && !validId(safeUpdates.doctorId))
      return res.status(400).json({ success: false, message: 'Invalid doctorId' });

    // ✅ If date or time is being changed, re-check for conflicts
    if (safeUpdates.date || safeUpdates.time || safeUpdates.doctorId || safeUpdates.status) {
      const checkDate = safeUpdates.date || existingAppointment.date;
      const checkTime = safeUpdates.time || existingAppointment.time;
      const checkDoctor = safeUpdates.doctorId || existingAppointment.doctorId;

      const conflict = await Appointment.findOne({
        _id: { NE: id },
        owner_id: req.owner_id,
        doctorId: checkDoctor,
        date: checkDate,
        time: checkTime,
        status: { NOT_IN: ['CANCELLED'] }
      });
      if (conflict)
        return res.status(409).json({
          success: false,
          message: 'Doctor already has an appointment at this date and time'
        });
    }

    const appointment = await Appointment.findOneAndUpdate(
      { _id: id, owner_id: req.owner_id, status:existingAppointment.status },
      safeUpdates,
      { returnDocument: 'after', runValidators: true }
    )
      .include('doctorId', 'staffname specialization')
      .include('patientId', 'title firstName middleName lastName suffix phone');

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

    if (!validId(id))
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
        owner_id: req.owner_id,
        status: { NOT_IN: ['CANCELLED', 'COMPLETED'] },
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
      .include('doctorId', 'staffname phone')
      .include('patientId', 'title firstName middleName lastName suffix phone');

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
// - Doctor  → sees only their own appointments
// - Owner   → sees all clinic appointments, optionally filter by ?doctorId=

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
      owner_id: req.owner_id,
      date: { GTE: from, LT: to }
    };

    if (req.user.role === 'Doctor') {
      // Doctors only see their own appointments — ignore any doctorId param
      query.doctorId = req.user._id;
    } else if (isClinicFounderRole(req.user.role) && doctorId) {
      // Founder can optionally filter by a specific doctor
      if (!validId(doctorId))
        return res.status(400).json({ success: false, message: 'Invalid doctorId' });
      query.doctorId = doctorId;
    }
    // If Owner with no doctorId filter → fetch all clinic appointments

    const appointments = await Appointment.find(query)
      .include('doctorId', 'staffname specialization')
      .include('patientId', 'title firstName middleName lastName suffix phone age gender')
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
