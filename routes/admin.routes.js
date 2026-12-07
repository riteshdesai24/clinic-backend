const router = require('express').Router();
const controller = require('../controllers/admin.controller');
const { protect } = require('../middlewares/auth');
const { authLimiter } = require('../middlewares/rateLimiter');
const adminAssetUpload = require('../middlewares/adminAssetUpload');

router.post('/register', authLimiter, controller.register);
router.get('/profile', protect, controller.getProfile);
router.get('/:id', protect, controller.getById);
router.put('/:id', protect, adminAssetUpload, controller.update);
router.delete('/:id', protect, controller.remove);

module.exports = router;
