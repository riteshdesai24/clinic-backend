const reports = require('../db/reports');
const { parseAutocompleteQuery } = require('../utils/autocomplete');
const TreatmentType = require('../models/TreatmentType');
const Treatment = require('../models/Treatment');
const TreatmentCategory = require('../models/TreatmentCategory');
const { validId } = require('../db/id');
const logger = require('../utils/logger');

const normalizeStatus = (status) => {
  if (typeof status !== 'string') return null;
  const value = status.trim().toUpperCase();
  if (value === 'AC' || value === 'ACTIVE') return 'ACTIVE';
  if (value === 'IN' || value === 'INACTIVE') return 'INACTIVE';
  return null;
};

async function readTreatment(body, owner_id, creating = false) {
  const fields = [
    'name', 'description', 'duration', 'price', 'status', 'treatmentCategoryId',
    'codeType', 'code', 'perUnit', 'taxRate', 'usualSittings', 'treatmentCode',
    'smsEnabled', 'whatsappEnabled', 'labTaskApplicable'
  ];
  const data = Object.fromEntries(fields.filter(field => Object.hasOwn(body, field)).map(field => [field, body[field]]));
  if ((creating || data.name !== undefined) && (typeof data.name !== 'string' || !data.name.trim())) {
    return { error: 'Treatment name is required.' };
  }
  for (const field of ['name', 'description', 'code', 'treatmentCode']) {
    if (!Object.hasOwn(data, field)) continue;
    if (typeof data[field] !== 'string') return { error: `${field} must be text.` };
    data[field] = data[field].trim();
  }

  if (creating || Object.hasOwn(data, 'treatmentCategoryId')) {
    const id = data.treatmentCategoryId;
    if (typeof id !== 'string' || !validId(id) || !await TreatmentCategory.exists({ _id: id, owner_id })) {
      return { error: 'Select a treatment category from this clinic.' };
    }
  }
  if ((creating || Object.hasOwn(data, 'codeType')) && !['HS', 'SA'].includes(data.codeType)) {
    return { error: 'Select HSN or SAC as the code type.' };
  }
  for (const field of ['perUnit', 'smsEnabled', 'whatsappEnabled', 'labTaskApplicable']) {
    if (Object.hasOwn(data, field) && typeof data[field] !== 'boolean') return { error: `${field} must be true or false.` };
  }
  if (Object.hasOwn(data, 'usualSittings') && (!Number.isSafeInteger(data.usualSittings) || data.usualSittings < 1)) {
    return { error: 'Usual number of sittings must be a positive whole number.' };
  }
  for (const field of ['price', 'duration', 'taxRate']) {
    if (data[field] == null) continue;
    if (!Number.isFinite(data[field]) || data[field] < 0 || (field === 'taxRate' && data[field] > 100)) {
      return { error: field === 'taxRate' ? 'Tax rate must be between 0 and 100.' : `${field} must be a non-negative number.` };
    }
  }
  if (Object.hasOwn(data, 'status')) {
    data.status = normalizeStatus(data.status);
    if (!data.status) return { error: 'Invalid status value.' };
  }
  return { data };
}

// ─── Create Treatment Master ────────────────────────────────────────────────

exports.create = async (req, res) => {
  try {
    const owner_id = req.owner_id;
    const { data, error } = await readTreatment(req.body, owner_id, true);
    if (error) return res.status(400).json({ success: false, message: error });
    const fields = { ...data, enteredBy: req.user._id, owner_id, workbookDetails: req.treatmentImportDetails };
    let treatmentMaster;
    if (req.isTreatmentWorkbookImport) {
      const identity = { owner_id, treatmentCategoryId: data.treatmentCategoryId, name: data.name };
      const now = new Date();
      const result = await TreatmentType.findOneAndUpdate(identity, {
        ON_INSERT: { ...fields, createdAt: now, updatedAt: now }
      }, {
        upsert: true, returnDocument: 'after', runValidators: true, includeResultMetadata: true,
        collation: { locale: 'en', strength: 2 }, timestamps: false
      });
      if (result.lastErrorObject.updatedExisting) {
        return res.status(409).json({ success: false, message: 'This treatment already exists in this category.' });
      }
      treatmentMaster = result.value;
    } else {
      treatmentMaster = await TreatmentType.create(fields);
    }

    logger.info(`Treatment Master created: ${treatmentMaster._id}`);

    return res.status(201).json({
      success: true,
      message: 'Treatment Master created successfully',
      data: treatmentMaster
    });

  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: 'Treatment Master already exists' });
    }
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    logger.error('Create Treatment Master Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── List Treatment Masters ──────────────────────────────────────────────────

exports.getAll = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      search,
      treatmentCategoryId,
      status,
      sortBy,
      sortDirection
    } = req.query;

    const pageNum = Math.max(parseInt(page) || 1, 1);
    const pageLimit = Math.min(Math.max(parseInt(limit) || 10, 1), 100);

    // ✅ Always scoped to clinic
    const owner_id = req.owner_id;
    const query = { OR: [{ owner_id }, { owner_id: null }] };

    if (status) {
      query.status = normalizeStatus(status);
      if (!query.status) return res.status(400).json({ success: false, message: 'Invalid status value' });
    }
    if (treatmentCategoryId !== undefined) {
      if (typeof treatmentCategoryId !== 'string' || !validId(treatmentCategoryId)) {
        return res.status(400).json({ success: false, message: 'Invalid treatment category ID' });
      }
      query.treatmentCategoryId = treatmentCategoryId;
    }

    const { term, regex } = parseAutocompleteQuery({ search });
    if (term) query.AND = [{ OR: [{ name: regex }, { description: regex }, { code: regex }, { treatmentCode: regex }] }];

    const offset = (pageNum - 1) * pageLimit;
    const direction = sortDirection === 'desc' ? -1 : 1;
    const find = TreatmentType.find(query);
    const sort = sortBy === 'name' ? { name: direction, _id: direction } : { createdAt: -1, _id: -1 };
    const pageQuery = sortBy === 'category'
      ? reports.byCategory(query,owner_id,direction,offset,pageLimit)
      : find.sort(sort).skip(offset).limit(pageLimit);
    const [data, count] = await Promise.all([pageQuery, TreatmentType.count(query)]);

    return res.json({
      success: true,
      page: pageNum,
      limit: pageLimit,
      totalPages: Math.ceil(count / pageLimit),
      count,
      data
    });

  } catch (err) {
    logger.error('List Treatment Masters Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Get Treatment Master By ID ──────────────────────────────────────────────

exports.getById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!validId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid treatment ID' });
    }

    const treatmentMaster = await TreatmentType.findOne({
      _id: id,
      OR: [{ owner_id: req.owner_id }, { owner_id: null }]
    });

    if (!treatmentMaster) {
      return res.status(404).json({ success: false, message: 'Treatment Master not found' });
    }

    return res.json({ success: true, data: treatmentMaster });

  } catch (err) {
    logger.error('Get Treatment Master Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Update Treatment Master ─────────────────────────────────────────────────

exports.update = async (req, res) => {
  try {
    const { id } = req.params;

    if (!validId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid treatment ID' });
    }

    const { data: safeUpdates, error } = await readTreatment(req.body, req.owner_id);
    if (error) return res.status(400).json({ success: false, message: error });
    if (!Object.keys(safeUpdates).length) {
      return res.status(400).json({ success: false, message: 'No updatable treatment fields provided' });
    }

    const treatmentMaster = await TreatmentType.findOneAndUpdate(
      { _id: id, owner_id: req.owner_id },
      safeUpdates,
      { returnDocument: 'after', runValidators: true }
    );

    if (!treatmentMaster) {
      return res.status(404).json({ success: false, message: 'Treatment Master not found' });
    }

    logger.info(`Treatment Master updated: ${id} by user: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Treatment Master updated successfully',
      data: treatmentMaster
    });

  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ success: false, message: 'Treatment Master already exists' });
    }
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    logger.error('Update Treatment Master Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ─── Delete Treatment Master ─────────────────────────────────────────────────

exports.remove = async (req, res) => {
  try {
    const { id } = req.params;

    if (!validId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid treatment ID' });
    }

    const inUse = await Treatment.exists({
      owner_id: req.owner_id,
      OR: [{ treatmentMasterId: id }, { 'treatments.treatmentMasterId': id }]
    });
    if (inUse) {
      return res.status(409).json({ success: false, message: 'This treatment master is used by a patient treatment.' });
    }

    const treatmentMaster = await TreatmentType.findOneAndDelete({
      _id: id,
      owner_id: req.owner_id // ✅ clinic-scoped
    });

    if (!treatmentMaster) {
      return res.status(404).json({ success: false, message: 'Treatment Master not found' });
    }

    logger.info(`Treatment Master deleted: ${id} by user: ${req.user._id}`);

    return res.json({
      success: true,
      message: 'Treatment Master deleted successfully'
    });

  } catch (err) {
    logger.error('Delete Treatment Master Error', { error: err.message, stack: err.stack });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
