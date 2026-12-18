const router = require('express').Router();
const plans = require('../controllers/plan.controller');
// The shared price catalog is read-only from clinic sessions.
router.get('/', plans.list);
router.get('/:id', plans.getById);
module.exports = router;
