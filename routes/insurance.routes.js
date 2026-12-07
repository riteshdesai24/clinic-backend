const multer = require('multer');
const c = require('../controllers/insurance.controller');
const { protect, allowRoles } = require('../middlewares/auth');
const router = require('express').Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});

// Create insurance
router.use(protect, allowRoles('ADMIN', 'STAFF', 'DOCTOR'));

router.post('/', c.create);

// Import insurances from CSV / XLSX
router.post('/import', upload.single('file'), c.importFile);

// List insurances
router.get('/', c.list);

// Insurance detail
router.get('/:id', c.getById);

// Update insurance
router.put('/:id', c.update);

// Delete insurance
router.delete('/:id', c.remove);

module.exports = router;
