const { Table, define, Id } = require('../db/model');

const AppointmentSchema = new Table(
  {
    enteredBy: { type: Id, immutable: true },
    owner_id: {
      type: Id,
      ref: 'User',
      required: true,
      index: true
    },
    doctorId: {
      type: Id,
      ref: 'User',
      required: true,
      index: true
    },
    patientId: {
      type: Id,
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
    treatmentCategoryId: { type: Id, ref: 'TreatmentCategory' },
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
      type: Id,
      ref: 'Treatment',
      default: null
    },
    // ✅ NEW: soft-delete meta
    cancelledAt: {
      type: Date,
      default: null
    },
    cancelledBy: {
      type: Id,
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
AppointmentSchema.index({ owner_id: 1, doctorId: 1, date: 1, time: 1 }, {
  unique: true,
  when: "status <> 'CANCELLED'"
});

module.exports = define('Appointment', AppointmentSchema);
