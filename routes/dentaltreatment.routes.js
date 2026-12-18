const TreatmentType = require('../models/TreatmentType');
const workbook = require('../controllers/listWorkbook.controller');
const Category = require('../models/TreatmentCategory');
const router = require('express').Router();
const controller = require('../controllers/dentaltreatment.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.get('/export', protect, allowRoles('Owner', 'Staff', 'Doctor'), workbook.treatmentExport(TreatmentType));
router.get('/import/template', protect, allowRoles('Owner', 'Staff'), workbook.treatmentTemplate);
router.post('/import', protect, allowRoles('Owner', 'Staff'), workbook.upload, workbook.treatmentImport(controller.create, Category));

router.use('/categories', require('./treatmentCategory.routes'));

// ========================
// CREATE TREATMENT MASTER
// ========================
router.post(
  '/',
  protect,
  allowRoles('Owner', 'Staff'),
  controller.create
);

// ========================
// LIST TREATMENT MASTERS
// ========================
router.get(
  '/',
  protect,
  allowRoles('Owner', 'Staff', 'Doctor'),
  controller.getAll
);

// ========================
// GET TREATMENT MASTER BY ID
// ========================
router.get(
  '/:id',
  protect,
  allowRoles('Owner', 'Staff', 'Doctor'),
  controller.getById
);

// ========================
// UPDATE TREATMENT MASTER
// ========================
router.put(
  '/:id',
  protect,
  allowRoles('Owner', 'Staff'),
  controller.update
);

// ========================
// DELETE TREATMENT MASTER
// ========================
router.delete(
  '/:id',
  protect,
  allowRoles('Owner'),
  controller.remove
);

module.exports = router;
