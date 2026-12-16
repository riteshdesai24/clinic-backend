const { parseAutocompleteQuery } = require('../utils/autocomplete');
const TreatmentType = require('../models/TreatmentType');
const Treatment = require('../models/Treatment');
const TreatmentCategory = require('../models/TreatmentCategory');
const mongoose = require('mongoose');
const logger = require('../utils/logger');

const normalizeStatus = (status) => {
  if (typeof status !== 'string') return null;
  const value = status.trim().toUpperCase();
  if (value === 'AC' || value === 'ACTIVE') return 'ACTIVE';
  if (value === 'IN' || value === 'INACTIVE') return 'INACTIVE';
  return null;
};

async function readTreatment(body, clinicId, creating = false) {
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
    if (typeof id !== 'string' || !mongoose.isValidObjectId(id) || !await TreatmentCategory.exists({ _id: id, clinicId })) {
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
    const clinicId = req.clinicId;
    const { data, error } = await readTreatment(req.body, clinicId, true);
    if (error) return res.status(400).json({ success: false, message: error });
    const fields = { ...data, clinicId, workbookDetails: req.treatmentImportDetails };
    let treatmentMaster;
    if (req.isTreatmentWorkbookImport) {
      const identity = { clinicId, treatmentCategoryId: data.treatmentCategoryId, name: data.name };
      const now = new Date();
      const result = await TreatmentType.findOneAndUpdate(identity, {
        $setOnInsert: { ...fields, createdAt: now, updatedAt: now }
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
    const clinicId = req.clinicId;
    const query = { $or: [{ clinicId }, { clinicId: null }] };

    if (status) {
      query.status = normalizeStatus(status);
      if (!query.status) return res.status(400).json({ success: false, message: 'Invalid status value' });
    }
    if (treatmentCategoryId !== undefined) {
      if (typeof treatmentCategoryId !== 'string' || !mongoose.isValidObjectId(treatmentCategoryId)) {
        return res.status(400).json({ success: false, message: 'Invalid treatment category ID' });
      }
      query.treatmentCategoryId = treatmentCategoryId;
    }

    const { term, regex } = parseAutocompleteQuery({ search });
    if (term) query.$and = [{ $or: [{ name: regex }, { description: regex }, { code: regex }, { treatmentCode: regex }] }];

    const offset = (pageNum - 1) * pageLimit;
    const direction = sortDirection === 'desc' ? -1 : 1;
    const find = TreatmentType.find(query);
    const sort = sortBy === 'name' ? { name: direction, _id: direction } : { createdAt: -1, _id: -1 };
    const pageQuery = sortBy === 'category'
      ? TreatmentType.aggregate([
        { $match: find.cast(TreatmentType) },
        { $lookup: {
          from: TreatmentCategory.collection.name,
          localField: 'treatmentCategoryId',
          foreignField: '_id',
          pipeline: [{ $match: { clinicId: new mongoose.Types.ObjectId(String(clinicId)) } }, { $project: { name: 1 } }],
          as: '_category'
        } },
        { $sort: { '_category.name': direction, name: 1, _id: 1 } },
        { $skip: offset },
        { $limit: pageLimit },
        { $unset: '_category' }
      ]).collation({ locale: 'en', strength: 2 })
      : find.sort(sort).skip(offset).limit(pageLimit);
    const [data, count] = await Promise.all([pageQuery, TreatmentType.countDocuments(query)]);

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

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid treatment ID' });
    }

    const treatmentMaster = await TreatmentType.findOne({
      _id: id,
      $or: [{ clinicId: req.clinicId }, { clinicId: null }]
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

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid treatment ID' });
    }

    const { data: safeUpdates, error } = await readTreatment(req.body, req.clinicId);
    if (error) return res.status(400).json({ success: false, message: error });
    if (!Object.keys(safeUpdates).length) {
      return res.status(400).json({ success: false, message: 'No updatable treatment fields provided' });
    }

    const treatmentMaster = await TreatmentType.findOneAndUpdate(
      { _id: id, clinicId: req.clinicId },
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

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid treatment ID' });
    }

    const inUse = await Treatment.exists({
      clinicId: req.clinicId,
      $or: [{ treatmentMasterId: id }, { 'treatments.treatmentMasterId': id }]
    });
    if (inUse) {
      return res.status(409).json({ success: false, message: 'This treatment master is used by a patient treatment.' });
    }

    const treatmentMaster = await TreatmentType.findOneAndDelete({
      _id: id,
      clinicId: req.clinicId // ✅ clinic-scoped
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
