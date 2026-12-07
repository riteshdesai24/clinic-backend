const { profileRoleFor } = require('./publicProfileRole');
const clinicApiResponse = require('./clinicApiResponse');
const { profileFields } = require('./userProfileFields');

const safeAdmin = (user, clinic) => ({
  adminId: String(user._id),
  accessMatrix: user.accessMatrix,
  ...Object.fromEntries(profileFields.map((field) => [field, user[field]])),
  profileRole: profileRoleFor(user),
  phone: user.phone,
  email: user.email,
  clinicName: user.clinicName || clinic?.name,
  profilePic: user.profilePic || null,
  clinicLogo: user.clinicLogo || clinic?.clinicLogo || null,
  address: user.address || clinic?.address?.street || '',
  pincode: user.pincode || clinic?.pincode || '',
  documents: user.documents || [],
  status: user.isActive && !user.isDeleted ? 'active' : 'inactive',
  isDeleted: Boolean(user.isDeleted),
  isDoctorListVisible: Boolean(user.isDoctorListVisible),
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
  deactivatedAt: user.deletedAt || undefined
});

const adminAuthResponse = ({ user, clinic, token, message }) => {
  const response = clinicApiResponse({
    user,
    clinicOwner: {
      ...user.toObject(),
      clinicName: clinic?.name || user.clinicName,
      phone: clinic?.phone || user.phone
    },
    logoOwner: user,
    token,
    message
  });
  const data = { ...safeAdmin(user, clinic), ...response.data };
  return { ...response, user: data, data };
};

module.exports = { adminAuthResponse, safeAdmin };
