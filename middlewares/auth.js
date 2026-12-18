const {expireTrial}=require('../utils/trial');
const jwt=require('jsonwebtoken');
const User=require('../models/User');
const {validId}=require('../db/id');
const {scope}=require('../db/context');
const {permitted,auditDenials}=require('./rights');
const {isClinicFounderRole}=require('../utils/clinicFounderRoles');

exports.protect=async (req,res,next)=>{
  const invalid=()=>res.status(401).json({success:false,message:'Invalid or expired session'});
  const match=/^Bearer ([^\s]+)$/.exec(req.headers.authorization||'');
  if (!match) return invalid();
  let claims;
  try { claims=jwt.verify(match[1],process.env.JWT_SECRET,{algorithms:['HS256']}); }
  catch {return invalid();}
  if (!validId(claims.userId)||!validId(claims.owner_id)||claims.purpose||!Number.isInteger(claims.exp)||
      !['Owner','Owner and Doctor','Staff','Doctor'].includes(claims.role)) return invalid();
  try {
    return await scope.run(claims.owner_id,async()=>{
      const user=await User.findById(claims.userId).select('+tokenVersion');
      if(!user||user.role!==claims.role||claims.tokenVersion!==user.tokenVersion||user.owner_id!==claims.owner_id) return invalid();
      req.user=user;
      req.owner_id=claims.owner_id;
      auditDenials(req,res);
      const deny=()=>res.status(403).json({success:false,message:'Access denied'});
      if (!user.isActive||user.isDeleted||user.loginEnabled===false)return deny();
      const owner=user._id===claims.owner_id?user:await User.findById(claims.owner_id).select('role isActive isDeleted plan planActivatedAt planExpiresAt trialState');
      if (!owner||!isClinicFounderRole(owner.role)||!owner.isActive||owner.isDeleted)return deny();
      await expireTrial(owner);
      const renewal=req.baseUrl==='/api/payments'||(req.method==='GET'&&req.baseUrl==='/api/users'&&/^\/me\/?$/i.test(req.path));
      if (owner.trialState==='EXPIRED'&&!renewal)return res.status(403).json({success:false,code:'TRIAL_EXPIRED',message:'Your free month has ended.'});
      if (!permitted(req)) return deny();
      return next();
    });
  }catch(error){return next(error);}
};

exports.authorize=(...roles)=>(req,res,next)=>{
  const role=req.user?.role;
  if (!role) return res.status(401).json({success:false,message:'Authentication required'});
  const allowed=roles.includes(role)||(role==='Owner and Doctor'&&roles.includes('Owner'));
  if (!allowed||!permitted(req)) return res.status(403).json({success:false,message:'Access denied'});
  return next();
};
exports.allowRoles=exports.authorize;
