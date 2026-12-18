const workbook = require('../controllers/listWorkbook.controller');
const router = require('express').Router();
const { validId } = require('../db/id');
const Category = require('../models/TreatmentCategory');
const Appointment = require('../models/Appointment');
const TreatmentType = require('../models/TreatmentType');
const { parseAutocompleteQuery } = require('../utils/autocomplete');
const { protect, allowRoles } = require('../middlewares/auth');

router.use(protect);

router.get('/', allowRoles('Owner', 'Staff', 'Doctor'), async (req, res, next) => {
  try {
    const filter = { owner_id: req.owner_id };
    const { term, regex } = parseAutocompleteQuery(req.query);
    if (term) filter.OR = [{ name: regex }, { code: regex }];
    const query = Category.find(filter).sort({ name: 1, _id: 1 }).lean();
    if (req.query.page === undefined && req.query.limit === undefined) {
      return res.json({ success: true, data: await query });
    }
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const [data, count] = await Promise.all([
      query.skip((page - 1) * limit).limit(limit),
      Category.count(filter)
    ]);
    return res.json({ success: true, page, limit, count, totalPages: Math.ceil(count / limit), data });
  } catch (error) {
    next(error);
  }
});

router.get('/export', allowRoles('Owner', 'Staff', 'Doctor'), workbook.categoryExport(Category));
router.get('/import/template', allowRoles('Owner', 'Staff'), workbook.categoryTemplate);
router.post('/import', allowRoles('Owner', 'Staff'), workbook.upload, workbook.categoryImport(saveCategory));

router.get('/:id', allowRoles('Owner', 'Staff', 'Doctor'), async (req, res, next) => {
  const { id } = req.params;
  if (!validId(id)) return res.status(400).json({ success: false, message: 'Invalid category ID.' });
  try {
    const data = await Category.findOne({ _id: id, owner_id: req.owner_id }).lean();
    if (!data) return res.status(404).json({ success: false, message: 'Treatment category not found.' });
    return res.json({ success: true, data });
  } catch (error) {
    return next(error);
  }
});

function readCategory(body) {
  const { codeType, color, setAppointmentDuration, durationMinutes } = body;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!name || !['HS', 'SA'].includes(codeType) || typeof color !== 'string' ||
      !/^#[0-9a-f]{6}$/i.test(color) || typeof setAppointmentDuration !== 'boolean') return null;
  if (setAppointmentDuration && (!Number.isSafeInteger(durationMinutes) || durationMinutes < 1)) return null;
  return { name, codeType, code, color, setAppointmentDuration, durationMinutes: setAppointmentDuration ? durationMinutes : null };
}

async function saveCategory(req, res, next) {
  const id = req.params.id;
  if (id && !validId(id)) return res.status(400).json({ success: false, message: 'Invalid category ID.' });
  const fields = readCategory(req.body);
  if (!fields) return res.status(400).json({ success: false, message: 'Enter a name, code type, color, and a valid duration when enabled.' });

  try {
    const owner_id = req.owner_id;
    const data = id
      ? await Category.findOneAndUpdate({ _id: id, owner_id }, fields, { returnDocument: 'after', runValidators: true })
      : await Category.create({ ...fields, enteredBy: req.user._id, owner_id, workbookDetails: req.categoryImportDetails });
    if (!data) return res.status(404).json({ success: false, message: 'Treatment category not found.' });
    return res.status(id ? 200 : 201).json({ success: true, data });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: 'A treatment category with that name already exists.' });
    return next(error);
  }
}

router.post('/', allowRoles('Owner', 'Staff'), saveCategory);
router.put('/:id', allowRoles('Owner', 'Staff'), saveCategory);

router.delete('/:id', allowRoles('Owner'), async (req, res, next) => {
  const { id } = req.params;
  if (!validId(id)) return res.status(400).json({ success: false, message: 'Invalid category ID.' });
  try {
    const owner_id = req.owner_id;
    const references = { owner_id, treatmentCategoryId: id };
    const [appointment, treatment] = await Promise.all([
      Appointment.exists(references),
      TreatmentType.exists(references)
    ]);
    if (appointment || treatment) {
      return res.status(409).json({ success: false, message: 'This category is used by an appointment or treatment.' });
    }
    const result = await Category.deleteOne({ _id: id, owner_id });
    if (!result.deletedCount) return res.status(404).json({ success: false, message: 'Treatment category not found.' });
    return res.json({ success: true, message: 'Treatment category deleted.' });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
