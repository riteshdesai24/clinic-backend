const { key, readFlag, readDate } = require('./treatmentCategoryWorkbook');

const headers = [
  'Treatment Category', 'Treatment', 'SMS', 'WA', 'Tax Rate %', 'Default Charges',
  'Total Charges', 'Lab Task Applicable', 'Treatment Code', 'Active',
  'Created On', 'Created By', 'Last Updated On', 'Last Updated By', 'Notes'
];

const matches = (columns) => ['treatmentcategory', 'treatment']
  .every(field => columns.some(column => key(column) === field));

const readAmount = (value, label) => {
  if (value === '') return undefined;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) throw new Error(`${label} must be a non-negative number.`);
  return amount;
};

const readRow = (columns, cells) => {
  const row = new Map(columns.map((column, index) => [key(column), cells[index]]));
  const [category, name, sms, whatsapp, tax, charges, total, lab, code, active, created, createdBy, updated, updatedBy, notes] =
    headers.map(header => row.get(key(header)) ?? '');
  return {
    body: {
      categoryName: String(category).trim(),
      name: String(name).trim(),
      codeType: 'HS',
      code: String(code).trim(),
      price: readAmount(charges, 'Default Charges'),
      taxRate: readAmount(tax, 'Tax Rate %'),
      status: readFlag(active, 'Active', true) ? 'ACTIVE' : 'INACTIVE'
    },
    importDetails: {
      sms: readFlag(sms, 'SMS', false),
      whatsapp: readFlag(whatsapp, 'WA', false),
      labTaskApplicable: readFlag(lab, 'Lab Task Applicable', false),
      totalCharges: readAmount(total, 'Total Charges'),
      sourceCreatedAt: readDate(created, 'Created On'),
      sourceCreatedBy: String(createdBy).trim(),
      sourceUpdatedAt: readDate(updated, 'Last Updated On'),
      sourceUpdatedBy: String(updatedBy).trim(),
      notes: String(notes).trim()
    }
  };
};

const exportRow = (treatment) => {
  const value = treatment.workbookDetails ?? {};
  const flag = (enabled) => enabled ? 'Yes' : 'No';
  const total = treatment.price == null ? '' : Math.round(treatment.price * (100 + (treatment.taxRate ?? 0))) / 100;
  return [
    treatment.treatmentCategoryId?.name ?? '', treatment.name, flag(value.sms), flag(value.whatsapp),
    treatment.taxRate ?? '', treatment.price ?? '', value.totalCharges ?? total,
    flag(value.labTaskApplicable), treatment.code ?? '', flag(treatment.status !== 'INACTIVE'),
    value.sourceCreatedAt ?? treatment.createdAt ?? '', value.sourceCreatedBy ?? '',
    value.sourceUpdatedAt ?? treatment.updatedAt ?? '', value.sourceUpdatedBy ?? '', value.notes ?? ''
  ];
};

module.exports = { headers, matches, readRow, exportRow };
