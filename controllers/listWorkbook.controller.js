const XLSX = require('xlsx');
const treatmentWorkbook = require('../utils/treatmentWorkbook');
const categoryWorkbook = require('../utils/treatmentCategoryWorkbook');
const patientWorkbook = require('../utils/patientWorkbook');
const multer = require('multer');
const Patient = require('../models/Patient');
const User = require('../models/User');
const patient = require('./patient.controller');
const doctor = require('./doctor.controller');
const logger = require('../utils/logger');

const maxImportRows = 500;
const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const uploadFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 }
}).single('file');

exports.upload = (req, res, next) => uploadFile(req, res, (error) => {
  if (error) return res.status(400).json({ success: false, message: 'Attach one Excel file of up to 2 MB in the file field.' });
  next();
});

const patientColumns = [
  'firstName', 'lastName', 'phone', 'email', 'gender', 'dob', 'age',
  'address1', 'address2', 'city', 'state', 'country', 'pincode'
];
const doctorColumns = [
  'staffname', 'firstName', 'lastName', 'email', 'phone', 'specialization',
  'registrationNumber', 'qualifications', 'yearsExperience', 'consultationFee', 'available'
];

const categoryColumns = ['name', 'codeType', 'code', 'color', 'setAppointmentDuration', 'durationMinutes'];
const treatmentColumns = [
  'name', 'treatmentCategoryId', 'categoryName', 'codeType', 'code',
  'price', 'perUnit', 'taxRate', 'duration', 'status', 'description'
];
const numericColumns = new Set(['age', 'yearsExperience', 'consultationFee', 'durationMinutes', 'price', 'taxRate', 'duration']);
const booleanColumns = new Set(['available', 'perUnit', 'setAppointmentDuration']);

const workbookCell = (field, value) => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (numericColumns.has(field) && typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    return Number(value);
  }
  if (booleanColumns.has(field) && typeof value !== 'boolean') {
    const text = String(value).trim().toLowerCase();
    if (['true', 'yes', '1'].includes(text)) return true;
    if (['false', 'no', '0'].includes(text)) return false;
  }
  if (numericColumns.has(field) || booleanColumns.has(field)) return value;
  return String(value).trim();
};

const createRow = async (create, req, body, context) => {
  let status = 200;
  let result;
  const response = {
    status(code) { status = code; return this; },
    json(payload) { result = payload; return this; }
  };
  await create({ user: req.user, clinicId: req.clinicId, body, ...context, params: {} }, response);
  return { status, message: result?.message };
};

const importRows = (columns, required, create, { patients = false, preview = false, sourceWorkbook, sourceContext } = {}) => async (req, res) => {
  if (!req.file || !/\.xlsx$/i.test(req.file.originalname) ||
      !req.file.buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    return res.status(400).json({ success: false, message: 'Attach an .xlsx workbook in the file field.' });
  }

  let rows;
  let firstDataRow;
  try {
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true, sheetRows: maxImportRows + 2, sheets: 0 });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const range = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
    if (range.e.r - range.s.r > maxImportRows) {
      return res.status(400).json({ success: false, message: `Import up to ${maxImportRows} rows at a time.` });
    }
    if (range.e.c - range.s.c >= 100) {
      return res.status(400).json({ success: false, message: 'Use a worksheet with at most 100 columns.' });
    }
    firstDataRow = range.s.r + 2;
    rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: true });
  } catch {
    return res.status(400).json({ success: false, message: 'Unable to read the Excel workbook.' });
  }

  const headers = (rows.shift() || []).map((value) => String(value).trim());
  const legacyPatient = patients && patientWorkbook.legacyHeaders(headers);
  const legacySource = sourceWorkbook?.matches(headers);
  const legacy = legacyPatient || legacySource;
  if (!legacy && (!required.every((field) => headers.includes(field)) ||
      columns.some((field) => headers.indexOf(field) !== headers.lastIndexOf(field)))) {
    return res.status(400).json({ success: false, message: `Use unique headers including ${required.join(', ')}.` });
  }
  if (rows.length > maxImportRows) {
    return res.status(400).json({ success: false, message: `Import up to ${maxImportRows} rows at a time.` });
  }
  const indexes = columns.map((field) => [field, headers.indexOf(field)]).filter(([, index]) => index >= 0);
  const results = { created: 0, ready: 0, skipped: 0, errors: [] };
  const previewPhones = new Set();

  for (const [index, cells] of rows.entries()) {
    if (legacy && patientWorkbook.isFooter(cells)) continue;
    const row = firstDataRow + index;
    let body = {};
    let importDetails;
    if (legacy) {
      if (!cells.some((cell) => cell !== '')) continue;
      try {
        const mapper = legacyPatient ? patientWorkbook.mapLegacyPatient : sourceWorkbook.readRow;
        ({ body, importDetails } = mapper(headers, cells));
      } catch (error) {
        results.errors.push({ row, message: error.message });
        continue;
      }
    } else {
      for (const [field, column] of indexes) {
        const cell = cells[column];
        if (cell === undefined || cell === '') continue;
        body[field] = workbookCell(field, cell);
      }
      if (!Object.keys(body).length) continue;
    }
    if (preview && previewPhones.has(body.phone)) {
      results.skipped += 1;
      results.errors.push({ row, message: 'Patient phone is repeated in this workbook.' });
      continue;
    }
    const context = legacySource ? { [sourceContext]: importDetails } : {};
    if (legacyPatient || preview) context.patientImport = { details: importDetails, preview };
    let result;
    try {
      result = await createRow(create, req, body, context);
    } catch (error) {
      logger.error('List Excel row import failed', { row, error: error.message });
      result = { status: 500, message: 'Unable to create record.' };
    }
    if (result.status === 201) results.created += 1;
    else if (result.status === 200 && preview) {
      results.ready += 1;
      previewPhones.add(body.phone);
    } else {
      if (result.status === 409) results.skipped += 1;
      results.errors.push({ row, message: result.message || 'Unable to create record.' });
    }
  }

  return res.json({ success: true, ...results });
};

const exportRows = (model, filters, columns, resource) => async (req, res) => {
  try {
    const documents = await model.find({ clinicId: req.clinicId, ...filters })
      .select(columns.join(' ')).sort({ _id: 1 }).lean();
    const rows = documents.map((record) => columns.map((field) => {
      const value = record[field];
      return value instanceof Date ? value.toISOString().slice(0, 10) : value ?? '';
    }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([columns, ...rows]), resource);
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true });
    res.set('Cache-Control', 'no-store');
    return res.attachment(`${resource}.xlsx`).type(mimeType).send(buffer);
  } catch (error) {
    logger.error('List Excel export failed', { resource, error: error.message });
    return res.status(500).json({ success: false, message: 'Unable to export Excel workbook.' });
  }
};

exports.importPatients = importRows(patientColumns, ['firstName', 'lastName', 'phone'], patient.create, { patients: true });
exports.previewPatients = importRows(patientColumns, ['firstName', 'lastName', 'phone'], patient.create, { patients: true, preview: true });
const template = (headers, sheetName, filename) => (_req, res) => {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([headers]);
  sheet['!cols'] = headers.map((header) => ({ wch: Math.max(18, header.length + 3) }));
  XLSX.utils.book_append_sheet(workbook, sheet, sheetName);
  return res.attachment(filename).type(mimeType)
    .send(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
};

exports.patientTemplate = template(Object.keys(patientWorkbook.columns), 'Patients', 'patient-import-template.xlsx');
exports.categoryTemplate = template(categoryWorkbook.headers, 'Sheet1', 'treatment-categories-template.xlsx');
const sourceExport = (format, filename, findRecords) => async (req, res, next) => {
  try {
    const records = await findRecords(req.clinicId);
    const sheet = XLSX.utils.aoa_to_sheet([format.headers, ...records.map(format.exportRow)], {
      cellDates: true, dateNF: 'dd-mm-yyyy hh:mm:ss'
    });
    sheet['!cols'] = format.headers.map(header => ({ wch: Math.max(18, header.length + 3) }));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
    res.set('Cache-Control', 'no-store');
    return res.attachment(filename).type(mimeType)
      .send(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  } catch (error) {
    return next(error);
  }
};
exports.categoryExport = (Category) => sourceExport(categoryWorkbook, 'treatment-categories.xlsx', clinicId =>
  Category.find({ clinicId }).sort({ name: 1, _id: 1 }).lean());
exports.treatmentExport = (Treatment) => sourceExport(treatmentWorkbook, 'treatment-masters.xlsx', clinicId =>
  Treatment.find({ clinicId }).sort({ name: 1, _id: 1 })
    .populate({ path: 'treatmentCategoryId', match: { clinicId }, select: 'name' }).lean());
exports.treatmentTemplate = template(treatmentWorkbook.headers, 'Sheet1', 'treatment-masters-template.xlsx');

exports.categoryImport = (create) => importRows(categoryColumns, ['name', 'codeType', 'color', 'setAppointmentDuration'],
  (req, res) => create(req, res, (error) => { throw error; }), { sourceWorkbook: categoryWorkbook, sourceContext: 'categoryImportDetails' });

exports.treatmentImport = (create, Category) => importRows(treatmentColumns, ['name', 'codeType'], async (req, res) => {
  req.isTreatmentWorkbookImport = true;
  if (!req.body.treatmentCategoryId && req.body.categoryName) {
    const category = await Category.findOne({ clinicId: req.clinicId, name: req.body.categoryName })
      .collation({ locale: 'en', strength: 2 }).select('_id');
    if (!category) return res.status(400).json({ message: 'Treatment category name was not found in this clinic.' });
    req.body.treatmentCategoryId = String(category._id);
  }
  return create(req, res);
}, { sourceWorkbook: treatmentWorkbook, sourceContext: 'treatmentImportDetails' });

exports.importDoctors = importRows(doctorColumns, ['staffname', 'email', 'registrationNumber'], doctor.create);
exports.exportPatients = exportRows(Patient, { isActive: true }, patientColumns, 'patients');
exports.exportDoctors = exportRows(User, {
  role: 'DOCTOR', profileRole: { $ne: 'Owner and Doctor' }, isActive: true, isDeleted: { $ne: true }
}, doctorColumns, 'doctors');
