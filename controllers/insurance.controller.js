const mongoose = require('mongoose');
const { parseAutocompleteQuery } = require('../utils/autocomplete');
const Insurance = require('../models/Insurance');
const Patient = require('../models/Patient');
const logger = require('../utils/logger');
const xlsx = require('xlsx');

const VALID_STATUSES = ['ACTIVE', 'INACTIVE', 'EXPIRED', 'PENDING'];
const NUMERIC_FIELDS = new Set(['premiumAmount', 'coverageAmount']);
const DATE_FIELDS = new Set(['startDate', 'endDate']);

const FIELD_ALIASES = {
  insurername: 'insuranceCompany',
  insurancecompany: 'insuranceCompany',
  insurancesubcompany: 'insuranceSubCompany',
  insurancepolicy: 'insurancePolicy',
  insuranceidnumber: 'insuranceIdNumber',
  company: 'companyName',
  companyname: 'companyName',
  policynumber: 'policyNumber',
  patientid: 'patientId',
  policytype: 'coverageType',
  coveragetype: 'coverageType',
  coverageamount: 'coverageAmount',
  plantype: 'planType',
  premiumamount: 'premiumAmount',
  startdate: 'startDate',
  enddate: 'endDate',
  holdername: 'holderName',
  email: 'contactEmail',
  contactemail: 'contactEmail',
  contactnumber: 'contactPhone',
  contactphone: 'contactPhone',
  address: 'address',
  status: 'status',
  notes: 'notes'
};

const SUPPORTED_FIELDS = new Set([
  'insuranceCompany',
  'insuranceSubCompany',
  'insurancePolicy',
  'insuranceIdNumber',
  'companyName',
  'policyNumber',
  'patientId',
  'coverageType',
  'coverageAmount',
  'planType',
  'premiumAmount',
  'startDate',
  'endDate',
  'holderName',
  'contactEmail',
  'contactPhone',
  'address',
  'status',
  'notes'
]);

const normalizeHeader = (value) =>
  value.toString().trim().toLowerCase().replace(/[-_\s]/g, '');

const parseValue = (field, value, { strict = false } = {}) => {
  if (value === null || value === undefined || value === '') return { value: undefined };
  if (NUMERIC_FIELDS.has(field)) {
    if (typeof value === 'boolean' || (typeof value !== 'number' && typeof value !== 'string')) {
      return { error: `${field} must be a non-negative number` };
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return strict ? { error: `${field} must be a non-negative number` } : { value: undefined };
    }
    return { value: parsed };
  }
  if (DATE_FIELDS.has(field)) {
    if (!(value instanceof Date) && typeof value !== 'string' && typeof value !== 'number') {
      return { error: `${field} must be a valid date` };
    }
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      return strict ? { error: `${field} must be a valid date` } : { value: undefined };
    }
    return { value: date };
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    return { error: `${field} must be a string` };
  }
  const str = String(value).trim();
  if (!str) return { value: undefined };
  if (field === 'status') {
    const upper = str.toUpperCase();
    if (!VALID_STATUSES.includes(upper)) return { error: `status must be one of: ${VALID_STATUSES.join(', ')}` };
    return { value: upper };
  }
  if (field === 'patientId' && !mongoose.isValidObjectId(str)) {
    return { error: 'Invalid patientId' };
  }
  return { value: str };
};

const mapRowToInsurance = (row, options = {}) => {
  const insurance = {};
  for (const rawKey of Object.keys(row)) {
    const normalized = normalizeHeader(rawKey);
    const field = FIELD_ALIASES[normalized] || normalized;
    if (!SUPPORTED_FIELDS.has(field)) continue;

    const parsed = parseValue(field, row[rawKey], options);
    if (parsed.error) return { error: parsed.error };
    if (parsed.value !== undefined) insurance[field] = parsed.value;
  }
  return { data: insurance };
};

/**
 * =====================================================
 * CREATE INSURANCE
 * =====================================================
 */
exports.create = async (req, res) => {
  try {
    const { data, error } = mapRowToInsurance(req.body, { strict: true });
    if (error) return res.status(400).json({ success: false, message: error });
    if (data.patientId && !(await Patient.exists({ _id: data.patientId, clinicId: req.clinicId }))) {
      return res.status(404).json({ success: false, message: 'Patient not found in this clinic' });
    }
    const insurance = await Insurance.create({
      ...data,
      clinicId: req.clinicId
    });

    return res.status(201).json({
      success: true,
      message: 'Insurance created successfully',
      data: insurance
    });
  } catch (error) {
    logger.error('Create Insurance Error', { error: error.message });

    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'Insurance policy already exists'
      });
    }
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ success: false, message: error.message });
    }

    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * =====================================================
 * LIST INSURANCES
 * =====================================================
 */
exports.list = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const query = { clinicId: req.clinicId };
    const { term, regex } = parseAutocompleteQuery(req.query);
    if (term) query.$or = ['insuranceCompany', 'insurerName', 'companyName', 'company', 'policyNumber'].map(field => ({ [field]: regex }));
    const [insurances, count] = await Promise.all([
      Insurance.find(query)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Insurance.countDocuments(query)
    ]);

    return res.json({
      success: true,
      message: 'Insurances fetched successfully',
      page,
      limit,
      count,
      totalPages: Math.ceil(count / limit),
      data: insurances
    });
  } catch (error) {
    console.error('List Insurance Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * =====================================================
 * GET INSURANCE DETAIL
 * =====================================================
 */
exports.getById = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid insurance ID' });
    }
    const insurance = await Insurance.findOne({ _id: req.params.id, clinicId: req.clinicId });

    if (!insurance) {
      return res.status(404).json({
        success: false,
        message: 'Insurance not found'
      });
    }

    return res.json({
      success: true,
      data: insurance
    });
  } catch (error) {
    logger.error('Get Insurance Error', { error: error.message });
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * =====================================================
 * UPDATE INSURANCE
 * =====================================================
 */
exports.update = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid insurance ID' });
    }
    const { data: updates, error } = mapRowToInsurance(req.body, { strict: true });
    if (error) return res.status(400).json({ success: false, message: error });
    if (!Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: 'No updatable insurance fields provided' });
    }
    if (updates.patientId && !(await Patient.exists({ _id: updates.patientId, clinicId: req.clinicId }))) {
      return res.status(404).json({ success: false, message: 'Patient not found in this clinic' });
    }

    const insurance = await Insurance.findOneAndUpdate(
      { _id: req.params.id, clinicId: req.clinicId },
      updates,
      { returnDocument: 'after', runValidators: true }
    );

    if (!insurance) {
      return res.status(404).json({
        success: false,
        message: 'Insurance not found'
      });
    }

    return res.json({
      success: true,
      message: 'Insurance updated successfully',
      data: insurance
    });
  } catch (error) {
    logger.error('Update Insurance Error', { error: error.message });
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: 'Insurance policy already exists' });
    }
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ success: false, message: error.message });
    }
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * =====================================================
 * DELETE INSURANCE
 * =====================================================
 */
exports.remove = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid insurance ID' });
    }
    const insurance = await Insurance.findOneAndDelete({ _id: req.params.id, clinicId: req.clinicId });

    if (!insurance) {
      return res.status(404).json({
        success: false,
        message: 'Insurance not found'
      });
    }

    return res.json({
      success: true,
      message: 'Insurance deleted successfully'
    });
  } catch (error) {
    console.error('Delete Insurance Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * =====================================================
 * IMPORT INSURANCES FROM CSV/XLSX
 * =====================================================
 */
exports.importFile = async (req, res) => {
  try {
    if (!req.file || !/\.(csv|xlsx|xls)$/i.test(req.file.originalname || '')) {
      return res.status(400).json({
        success: false,
        message: 'No valid CSV or Excel file uploaded. Please attach a .csv, .xlsx, or .xls file.'
      });
    }

    let workbook;
    try {
      workbook = xlsx.read(req.file.buffer, { type: 'buffer', cellDates: true });
    } catch {
      return res.status(400).json({ success: false, message: 'Unable to read uploaded file.' });
    }
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) {
      return res.status(400).json({
        success: false,
        message: 'Uploaded file contains no sheet data.'
      });
    }

    const sheet = workbook.Sheets[sheetName];
    const rows = xlsx.utils.sheet_to_json(sheet, { defval: '' });
    if (rows.length > 5000) {
      return res.status(400).json({ success: false, message: 'A maximum of 5000 rows can be imported at once.' });
    }
    const results = {
      created: 0,
      updated: 0,
      skipped: 0,
      errors: []
    };

    for (let index = 0; index < rows.length; index += 1) {
      const rowNumber = index + 2;
      const { data: mapped, error } = mapRowToInsurance(rows[index], { strict: true });
      if (error) {
        results.errors.push({ row: rowNumber, message: error });
        continue;
      }
      if (Object.keys(mapped).length === 0) {
        results.skipped += 1;
        continue;
      }
      if (mapped.patientId && !(await Patient.exists({ _id: mapped.patientId, clinicId: req.clinicId }))) {
        results.errors.push({ row: rowNumber, message: 'Patient not found in this clinic' });
        continue;
      }
      const data = { ...mapped, clinicId: req.clinicId };

      const lookupField = data.policyNumber ? { policyNumber: data.policyNumber }
        : data.insurancePolicy ? { insurancePolicy: data.insurancePolicy }
          : data.insuranceIdNumber ? { insuranceIdNumber: data.insuranceIdNumber }
            : null;

      try {
        if (lookupField) {
          const existing = await Insurance.findOne({ clinicId: req.clinicId, ...lookupField });
          if (existing) {
            await Insurance.findOneAndUpdate(
              { _id: existing._id, clinicId: req.clinicId },
              data,
              { returnDocument: 'after', runValidators: true }
            );
            results.updated += 1;
            continue;
          }
        }

        await Insurance.create(data);
        results.created += 1;
      } catch (error) {
        results.errors.push({ row: rowNumber, message: error.message });
      }
    }

    return res.json({
      success: true,
      message: 'Insurance import completed',
      data: results
    });
  } catch (error) {
    console.error('Import Insurance Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};
