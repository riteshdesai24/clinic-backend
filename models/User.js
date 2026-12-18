const { clinicFounderRoles } = require('../utils/clinicFounderRoles');
const { Table, define, Id } = require('../db/model');

const { days, timeFields, timePattern } = require('../utils/userProfileFields');

const WorkingDaySchema = new Table({
  working: { type: Boolean, required: true },
  ...Object.fromEntries(timeFields.map((field) => [field, { type: String, match: timePattern }]))
}, { _id: false });

const WorkingWeekSchema = new Table(
  Object.fromEntries(days.map((day) => [day, WorkingDaySchema])),
  { _id: false }
);

const SpecialWorkingHoursSchema = new Table({
  enabled: { type: Boolean, default: false },
  workingHours: WorkingWeekSchema
}, { _id: false });

const UserSchema = new Table(
  {
    // For Staff and Doctor — points to the Owner user's _id
    // For Owner — null/undefined
    owner_id: { required:true, immutable:true,
      type: Id,
      ref: 'User',  // ✅ self-reference to User (Owner), not Clinic
      index: true
    },

    // Link to the dedicated Clinic document. `owner_id` remains the user-based
    // tenant scope used by existing clinic data and APIs.
    clinicRecordId: {
      type: Id,
      ref: 'Clinic',
      index: true
    },

    staffname: {
      type: String,
      trim: true
    },

    email: {
      type: String,
      lowercase: true,
      trim: true
    },

    phone: {
      type: String,
      trim: true
    },
    phone2: { type: String, trim: true },
    uniqueId: { type: String, trim: true, unique: true, sparse: true },

    // Staff profile and employment details
    firstName: { type: String, trim: true },
    lastName: { type: String, trim: true },
    center: { type: String, trim: true },
    title: { type: String, trim: true },
    middleNames: { type: String, trim: true },
    phoneCountryCode: { type: String, trim: true },
    phone2CountryCode: { type: String, trim: true },
    workEmail: { type: String, trim: true, lowercase: true },
    isConsultant: { type: Boolean, default: false },
    isOrthodontist: { type: Boolean, default: false },
    isTeleCaller: { type: Boolean, default: false },
    isMarketing: { type: Boolean, default: false },
    isAccountant: { type: Boolean, default: false },
    loginEnabled: { type: Boolean, default: true },
    mobileAppAccessEnabled: { type: Boolean, default: true },
    workingHours: WorkingWeekSchema,
    specialWorkingHours1: SpecialWorkingHoursSchema,
    specialWorkingHours2: SpecialWorkingHoursSchema,
    registrationAuthority: { type: String, trim: true },
    dateOfBirth: { type: Date },
    gender: { type: String, trim: true },
    address: { type: String, trim: true },
    postalCode: { type: String, trim: true },
    emergencyContactName: { type: String, trim: true },
    emergencyContactPhone: { type: String, trim: true },
    emergencyRelationship: { type: String, trim: true },
    secondarySpecialization: { type: String, trim: true },
    registrationNumber: { type: String, trim: true },
    licenseExpiryDate: { type: Date },
    qualifications: { type: String, trim: true },
    yearsExperience: { type: Number, min: 0 },
    education: { type: String, trim: true },
    certifications: { type: String, trim: true },
    profession: { type: String, trim: true },
    department: { type: String, trim: true },
    position: { type: String, trim: true },
    consultationFee: { type: Number, min: 0 },
    professionalBio: { type: String, trim: true },
    employmentType: { type: String, trim: true },
    joiningDate: { type: Date },
    employeeId: { type: String, trim: true },
    employmentStatus: { type: String, trim: true },
    username: { type: String, trim: true },
    whatsapp: { type: String, trim: true },
    website: { type: String, trim: true },
    accessMatrix: { type: Object, default: require('../utils/accessMatrix').defaultRights },
    accessLevel: { type: String, trim: true },
    accountStatus: { type: String, trim: true },

    password: {
      type: String,
      select: false,
      required: true
    },

    role: {
      type: String,
      enum: [...clinicFounderRoles, 'Staff', 'Doctor'],
      required: true
    },

    // Only meaningful on Owner users
    plan: {
      type: String,
      enum: ['FREE', 'SILVER', 'GOLD', 'BRONZE', 'PLATINUM'],
      default: 'FREE'
    },

    planActivatedAt: Date,
    planExpiresAt: Date,
    trialState: { type: String, enum: ['ACTIVE', 'EXPIRED'] },
    trialStartedAt: { type: Date, immutable: true },
    trialKeys: { type: [String], default: undefined, select: false, immutable: true },

    isDoctorListVisible: { type: Boolean, default: false },
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: Date,
    profilePic: { type: String, trim: true },
    clinicLogo: { type: String, trim: true },
    documents: [{
      docId: { type: String, trim: true },
      name: { type: String, trim: true },
      url: { type: String, trim: true }
    }],

    // Only meaningful on Owner users
    clinicName: {
      type: String,
      trim: true
    },

    address1: { type: String, trim: true },
    address2: { type: String, trim: true },
    address3: { type: String, trim: true },
    country: { type: String, trim: true },
    state: { type: String, trim: true },
    city: { type: String, trim: true },
    countryId: { type: Id, ref: 'Country', default: null },
    stateId: { type: Id, ref: 'State', default: null },
    cityId: { type: Id, ref: 'City', default: null },
    pincode: { type: String, trim: true },

    logoContentType: {
      type: String,
      select: false
    },

    logoContent: {
      type: Buffer,
      select: false
    },

    logoUpdatedAt: Date,

    profilePicContentType: { type: String, select: false },
    profilePicContent: { type: Buffer, select: false },
    profilePicUpdatedAt: Date,

    // Doctor-only fields
    specialization: {
      type: String,
      trim: true
    },

    available: {
      type: Boolean,
      default: true
    },

    isActive: {
      type: Boolean,
      default: true
    },

    // 🔐 Forgot password (stored as SHA-256 hash)
    tokenVersion: { type: Number, default: 0, select: false },
    resetPasswordToken: { type: String, select: false },
    resetPasswordExpire: { type: Date, select: false }
  },
  { timestamps: true }
);

UserSchema.index(
  { phone: 1 },
  { unique: true, when: "role IN ('Owner','Owner and Doctor')" }
);
UserSchema.index(
  { email: 1 },
  { unique: true }
);

module.exports = define('User', UserSchema);
