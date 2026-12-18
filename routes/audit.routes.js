const router=require('express').Router();
const {protect,allowRoles}=require('../middlewares/auth');
const {transaction}=require('../db/mysql');
router.get('/',protect,allowRoles('Owner'),async(req,res,next)=>{
  try{
    const [rows]=await transaction(cx=>cx.execute(
      'SELECT id,actor_id,action,resource,target_id,status,created_at FROM audit_logs WHERE owner_id=? ORDER BY created_at DESC,id DESC LIMIT 100',
      [req.owner_id]));
    res.json({success:true,data:rows});
  }catch(error){next(error);}
});
module.exports=router;
