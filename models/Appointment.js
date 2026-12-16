const mongoose = require('mongoose');

const AppointmentSchema = new mongoose.Schema(
  {
    clinicId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    doctorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    patientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Patient',
      required: true,
      index: true
    },
    date: {
      type: Date,
      required: true
    },
    // ✅ NEW: time stored as "HH:MM" string (e.g. "14:30")
    time: {
      type: String,
      required: true,
      match: [/^\d{2}:\d{2}$/, 'Time must be in HH:MM format']
    },
    treatmentCategoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'TreatmentCategory' },
    durationMinutes: { type: Number, min: 1 },
    reason: { type: String, trim: true },
    type: { type: String, trim: true },
    waitlist: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ['PENDING', 'CONFIRMED', 'COMPLETED', 'CANCELLED'],
      default: 'PENDING'
    },
    notes: {
      type: String,
      trim: true
    },
    treatmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Treatment',
      default: null
    },
    // ✅ NEW: soft-delete meta
    cancelledAt: {
      type: Date,
      default: null
    },
    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    cancellationReason: {
      type: String,
      trim: true,
      default: null
    }
  },
  { timestamps: true }
);

// Enforce the same slot rule under concurrent writes. Cancelled slots can be reused.
AppointmentSchema.index({ clinicId: 1, doctorId: 1, date: 1, time: 1 }, {
  unique: true,
  partialFilterExpression: { status: { $in: ['PENDING', 'CONFIRMED', 'COMPLETED'] } }
});

module.exports = mongoose.model('Appointment', AppointmentSchema);
