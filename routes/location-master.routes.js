const router = require('express').Router();
const { protect, allowRoles } = require('../middlewares/auth');
const controller = require('../controllers/catalog.controller');

router.use(protect, allowRoles('Owner', 'Staff', 'Doctor'));

router.get('/countries/autocomplete', controller.autocompleteCountries);
router.get('/:type(countries|states|cities)', controller.listMaster);

module.exports = router;
