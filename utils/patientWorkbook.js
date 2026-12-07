const XLSX = require('xlsx');

const columns = {
  'Patient ID': 'sourcePatientId',
  Title: 'title',
  Name: 'sourceName',
  Gender: 'gender',
  'Date of birth': 'dob',
  Anniversary: 'anniversary',
  Mobile: 'phone',
  'Second Mobile': 'alternatePhone',
  'Email ID (Personal)': 'email',
  'Email ID (Work)': 'workEmail',
  Religion: 'religion',
  Race: 'race',
  'Ethnic Group': 'ethnicGroup',
  Group: 'patientGroup',
  'Rate card': 'rateCard',
  Insurance: 'insuranceCompany',
  Membership: 'membership',
  'Membership Expiry': 'membershipExpiry',
  Source: 'source',
  'Source Type': 'sourceType',
  Active: 'isActive',
  'Created On': 'sourceCreatedAt',
  'Created By': 'sourceCreatedBy',
  'Last Updated On': 'sourceUpdatedAt',
  'Last Updated By': 'sourceUpdatedBy',
  Notes: 'notes'
};

const metadata = [
  'sourcePatientId', 'sourceName', 'anniversary', 'patientGroup', 'rateCard',
  'membership', 'membershipExpiry', 'source', 'sourceType', 'sourceCreatedAt',
  'sourceCreatedBy', 'sourceUpdatedAt', 'sourceUpdatedBy', 'notes'
];

const dateFields = new Set(['dob', 'anniversary', 'membershipExpiry', 'sourceCreatedAt', 'sourceUpdatedAt']);
const key = (value) => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const sourceColumns = new Map(Object.entries(columns).map(([header, field]) => [key(header), field]));

const legacyHeaders = (headers) => ['name', 'mobile'].every((field) => headers.some((header) => key(header) === field));
const isFooter = (cells) => cells.some((cell) => /^count:\s*\d+$/i.test(String(cell).trim())) &&
  cells.every((cell) => !String(cell).trim() || /^count:\s*\d+$/i.test(String(cell).trim()));

const readDate = (value, field) => {
  if (typeof value === 'number') {
    const date = XLSX.SSF.parse_date_code(value);
    if (date) value = new Date(Date.UTC(date.y, date.m - 1, date.d, date.H, date.M, date.S));
  }
  if (typeof value === 'string') {
    const match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(value);
    if (match) value = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  }
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime()) ||
      (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && date.toISOString().slice(0, 10) !== value)) {
    throw new Error(`Invalid ${field} date.`);
  }
  return field === 'dob' || field === 'anniversary' || field === 'membershipExpiry'
    ? date.toISOString().slice(0, 10)
    : date.toISOString();
};

const mapLegacyPatient = (headers, cells) => {
  const data = {};
  headers.forEach((header, index) => {
    const field = sourceColumns.get(key(header));
    const value = cells[index];
    if (!field || value === undefined || value === '') return;
    if (dateFields.has(field)) data[field] = readDate(value, field);
    else if (field === 'isActive') {
      const status = key(value);
      if (!['yes', 'no', 'true', 'false', '1', '0'].includes(status)) throw new Error('Active must be Yes or No.');
      data[field] = ['yes', 'true', '1'].includes(status);
    } else data[field] = String(value).trim();
  });
  const [firstName, ...rest] = (data.sourceName || '').split(/\s+/).filter(Boolean);
  const lastName = rest.pop();
  if (!data.phone) throw new Error('Mobile is required.');
  if (!firstName || !lastName) throw new Error('Name must include a first and last name.');
  const middleName = rest.join(' ');
  const importDetails = Object.fromEntries(metadata.filter((field) => Object.hasOwn(data, field)).map((field) => [field, data[field]]));
  for (const field of metadata) delete data[field];
  return { body: { ...data, firstName, middleName, lastName }, importDetails };
};

module.exports = { columns, legacyHeaders, isFooter, mapLegacyPatient };
