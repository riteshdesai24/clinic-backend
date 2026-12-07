const labels = {
  profileRole: { OW: 'Owner', OD: 'Owner and Doctor', DR: 'Doctor', ST: 'Staff' },
  title: { DR: 'Dr', MR: 'Mr', M3: 'Ms', M2: 'Mrs', MX: 'Mx' },
  gender: { MA: 'Male', FE: 'Female', TR: 'Transgender', OT: 'Other', NS: 'Prefer not to say' },
  accessScope: { IN: 'inherit', NO: 'none', SD: 'sameDay', AD: 'anyDay' },
  paymentMethod: { CA: 'CASH', CD: 'CARD', UI: 'UPI', BT: 'BANK_TRANSFER', ON: 'ONLINE', OT: 'OTHER' }
};

function decodeDropdownCode(field, value) {
  const codes = labels[field];
  return codes && typeof value === 'string' && Object.hasOwn(codes, value) ? codes[value] : value;
}

module.exports = { decodeDropdownCode };
