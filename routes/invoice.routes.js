const router = require('express').Router();
const controller = require('../controllers/invoice.controller');
const { protect, allowRoles } = require('../middlewares/auth');

router.get('/public/:id/pdf', (req,res,next)=>req.headers.authorization?res.status(403).json({success:false,message:'Signed links only'}):next(),controller.publicPdf);
router.use(protect);
router.get('/dashboard/summary', allowRoles('Owner', 'Doctor'), controller.dashboardSummary);
router.get('/', allowRoles('Owner', 'Staff', 'Doctor'), controller.list);
router.post('/', allowRoles('Owner', 'Staff', 'Doctor'), controller.create);
router.get('/:id/pdf', allowRoles('Owner', 'Staff', 'Doctor'), controller.viewPdf);
router.post('/:id/send', allowRoles('Owner', 'Staff', 'Doctor'), controller.send);
router.post('/:id/payments', allowRoles('Owner', 'Staff', 'Doctor'), controller.addPayment);
module.exports = router;
