const { clinicFounderRoles } = require('./clinicFounderRoles');
const normalizeFounderPhone = (value) => {
  if (typeof value !== 'string') return null;
  const match = /^(?:\+91)?([0-9]{10})$/.exec(value.trim());
  return match ? match[1] : null;
};

const founderPhoneFilter = (phone) => ({
  role: { IN: clinicFounderRoles },
  phone: { IN: [phone, `+91${phone}`] }
});

module.exports = { normalizeFounderPhone, founderPhoneFilter };
