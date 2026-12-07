const { clinicAdminRoles } = require('./clinicAdminRoles');
const normalizeAdminPhone = (value) => {
  if (typeof value !== 'string') return null;
  const match = /^(?:\+91)?([0-9]{10})$/.exec(value.trim());
  return match ? match[1] : null;
};

const adminPhoneFilter = (phone) => ({
  role: { $in: clinicAdminRoles },
  phone: { $in: [phone, `+91${phone}`] }
});

module.exports = { normalizeAdminPhone, adminPhoneFilter };
