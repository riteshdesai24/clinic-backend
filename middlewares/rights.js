const {isClinicFounderRole} = require('../utils/clinicFounderRoles');
const {transaction} = require('../db/mysql');
const {validId} = require('../db/id');

function permitted(req) {
  const resource = req.baseUrl.toLowerCase().split('/')[2];
  const path = req.path.replace(/\/$/,'').toLowerCase();
  const read = ['GET','HEAD'].includes(req.method);
  const detail = /^\/[a-f0-9]{24}$/.test(path);
  const role = req.user.role;
  if (isClinicFounderRole(role)) return true;
  if (req.method === 'DELETE') return false;
  if (resource==='users' && read && path==='/me') return true;
  if (resource==='auth' && req.method==='POST' && path==='/change-password') return true;
  const rights=req.user.accessMatrix||{};
  const module={appointments:'appointment',patients:'patient',doctors:'doctor'}[resource];
  if (!module) return false;
  const action=read?'report':req.method==='POST'?'entry':'edit';
  const rule=rights[module]?.[action]?.scope;
  if (rule==='none' || (rule==='sameDay' && read)) return false;
  if (role==='Staff') {
    if (req.method==='POST') return path==='' && !['accessMatrix','rights','roles','role','tokenVersion','loginEnabled','isActive'].some(key=>Object.hasOwn(req.body||{},key));
    return read && (path==='' || detail || (resource==='appointments'?path==='/calendar':path==='/autocomplete'));
  }
  if (role!=='Doctor' || resource!=='appointments') return false;
  if (read) return path==='' || detail || path==='/calendar';
  return ['PUT','PATCH'].includes(req.method) && detail && Object.keys(req.body||{}).length===1 &&
    typeof req.body.status==='string' && req.body.status.toUpperCase()==='COMPLETED';
}

function auditDenials(req,res){
  const send=res.json.bind(res);
  const owner=req.owner_id, actor=req.user._id;
  const resource=req.baseUrl.split('/')[2]||'api';
  const target=req.path.split('/').find(validId)||null;
  res.json=function(body){
    if (![403,404].includes(res.statusCode)) return send(body);
    const status=res.statusCode;
    res.json=send;
    return transaction(cx=>cx.execute(
      'INSERT INTO audit_logs (owner_id,actor_id,action,resource,target_id,status) VALUES (?,?,?,?,?,?)',
      [owner,actor,req.method,resource,target,status]
    )).then(()=>send(body),()=>{res.status(503);return send({success:false,message:'Audit unavailable'});});
  };
}
module.exports={permitted,auditDenials};
