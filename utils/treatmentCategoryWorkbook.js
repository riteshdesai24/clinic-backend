const headers = [
  'Treatment Category', 'SMS', 'WA', 'Email', 'Active', 'SMS/WA before hours',
  'Email Before hours', 'Created On', 'Created By', 'Last Updated On',
  'Last Updated By', 'Notes'
];

const key = (value) => String(value).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const matches = (columns) => {
  const keys = columns.map(key);
  return keys.includes('treatmentcategory') && !keys.includes('treatment');
};

const readFlag = (value, label, fallback) => {
  if (value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['yes', 'true', '1'].includes(normalized)) return true;
  if (['no', 'false', '0'].includes(normalized)) return false;
  throw new Error(`${label} must be Yes or No.`);
};

const readHours = (value, label) => {
  if (value === '') return undefined;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < 0) throw new Error(`${label} must be a non-negative number.`);
  return hours;
};

const readDate = (value, label) => {
  if (value === '') return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) throw new Error(`${label} must be a valid Excel date.`);
  return date;
};

const readRow = (columns, cells) => {
  const row = new Map(columns.map((column, index) => [key(column), cells[index]]));
  const [name, sms, whatsapp, email, active, messageHours, emailHours, created, createdBy, updated, updatedBy, notes] =
    headers.map(header => row.get(key(header)) ?? '');
  return {
    body: { name: String(name).trim(), codeType: 'HS', color: '#0D78AD', setAppointmentDuration: false },
    importDetails: {
      sms: readFlag(sms, 'SMS', false),
      whatsapp: readFlag(whatsapp, 'WA', false),
      email: readFlag(email, 'Email', false),
      active: readFlag(active, 'Active', true),
      smsWhatsappBeforeHours: readHours(messageHours, 'SMS/WA before hours'),
      emailBeforeHours: readHours(emailHours, 'Email Before hours'),
      sourceCreatedAt: readDate(created, 'Created On'),
      sourceCreatedBy: String(createdBy).trim(),
      sourceUpdatedAt: readDate(updated, 'Last Updated On'),
      sourceUpdatedBy: String(updatedBy).trim(),
      notes: String(notes).trim()
    }
  };
};

const exportRow = (category) => {
  const value = category.workbookDetails ?? {};
  const flag = (enabled) => enabled ? 'Yes' : 'No';
  return [
    category.name, flag(value.sms), flag(value.whatsapp), flag(value.email),
    flag(value.active ?? true), value.smsWhatsappBeforeHours ?? '', value.emailBeforeHours ?? '',
    value.sourceCreatedAt ?? category.createdAt ?? '', value.sourceCreatedBy ?? '',
    value.sourceUpdatedAt ?? category.updatedAt ?? '', value.sourceUpdatedBy ?? '', value.notes ?? ''
  ];
};

module.exports = { headers, matches, readRow, exportRow, key, readFlag, readDate };
