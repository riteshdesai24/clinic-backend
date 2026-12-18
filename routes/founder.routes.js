const router = require('express').Router();
const controller = require('../controllers/founder.controller');
const { protect } = require('../middlewares/auth');
const { authLimiter } = require('../middlewares/rateLimiter');
const founderAssetUpload = require('../middlewares/founderAssetUpload');

router.post('/register', authLimiter, controller.register);
router.get('/profile', protect, controller.getProfile);
router.get('/:id', protect, controller.getById);
router.put('/:id', protect, founderAssetUpload, controller.update);
router.delete('/:id', protect, controller.remove);

module.exports = router;
