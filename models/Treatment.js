const { Table, define, Id } = require('../db/model');

const MedicineSchema = new Table(
  {
    name: { type: String, required: true, trim: true },
    dosage: { type: String, trim: true },    // e.g. "500mg"
    frequency: { type: String, trim: true }, // e.g. "Twice a day"
    duration: { type: String, trim: true }   // e.g. "5 days"
  },
  { _id: false }
);

const RecordedTreatmentSchema = new Table(
  {
    treatmentMasterId: {
      type: Id,
      ref: 'TreatmentType',
      required: true
    },
    treatmentName: { type: String, trim: true, required: true },
    treatmentPrice: { type: Number, min: 0 },
    discountAmount: { type: Number, min: 0 },
    durationMinutes: { type: Number, min: 1, validate: Number.isSafeInteger }
  },
  { _id: false }
);

const TreatmentSchema = new Table(
  {
    enteredBy: { type: Id, immutable: true },
    owner_id: {
      type: Id,
      ref: 'User', // ✅ Owner user = clinic
      required: true,
      index: true
    },

    appointmentId: {
      type: Id,
      ref: 'Appointment',
      required: true,
      index: true
    },

    patientId: {
      type: Id,
      ref: 'Patient',
      required: true,
      index: true
    },

    doctorId: {
      type: Id,
      ref: 'User', // ✅ Doctor user
      required: true,
      index: true
    },

    treatmentMasterId: {
      type: Id,
      ref: 'TreatmentType'
    },

    treatmentName: {
      type: String,
      trim: true
    },

    treatmentPrice: {
      type: Number,
      min: 0
    },

    treatments: {
      type: [RecordedTreatmentSchema],
      default: []
    },

    diagnosis: {
      type: String,
      required: true,
      trim: true
    },

    medicines: {
      type: [MedicineSchema],
      default: []
    },

    notes: {
      type: String,
      trim: true
    },

    followUpDate: {
      type: Date
    }
  },
  { timestamps: true }
);

module.exports = define('Treatment', TreatmentSchema);