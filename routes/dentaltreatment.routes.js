const TreatmentType = require('../models/TreatmentType');
const workbook = require('../controllers/listWorkbook.controller');
const Category = require('../models/TreatmentCategory');
const router = require('express').Router();
const controller = require('../controllers/dentaltreatment.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.get('/export', protect, allowRoles('ADMIN', 'STAFF', 'DOCTOR'), workbook.treatmentExport(TreatmentType));
router.get('/import/template', protect, allowRoles('ADMIN', 'STAFF'), workbook.treatmentTemplate);
router.post('/import', protect, allowRoles('ADMIN', 'STAFF'), workbook.upload, workbook.treatmentImport(controller.create, Category));

router.use('/categories', require('./treatmentCategory.routes'));

// ========================
// CREATE TREATMENT MASTER
// ========================
router.post(
  '/',
  protect,
  allowRoles('ADMIN', 'STAFF'),
  controller.create
);

// ========================
// LIST TREATMENT MASTERS
// ========================
router.get(
  '/',
  protect,
  allowRoles('ADMIN', 'STAFF', 'DOCTOR'),
  controller.getAll
);

// ========================
// GET TREATMENT MASTER BY ID
// ========================
router.get(
  '/:id',
  protect,
  allowRoles('ADMIN', 'STAFF', 'DOCTOR'),
  controller.getById
);

// ========================
// UPDATE TREATMENT MASTER
// ========================
router.put(
  '/:id',
  protect,
  allowRoles('ADMIN', 'STAFF'),
  controller.update
);

// ========================
// DELETE TREATMENT MASTER
// ========================
router.delete(
  '/:id',
  protect,
  allowRoles('ADMIN'),
  controller.remove
);

module.exports = router;
