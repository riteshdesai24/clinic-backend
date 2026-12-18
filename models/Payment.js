
const { Table, define, Id } = require('../db/model');
module.exports = define('Payment', new Table({
  owner_id:{ type:Id, required:true, index:true },
  plan:{ type:String, required:true },
  durationMonths:{ type:Number, required:true, default:1, min:1 },
  orderId:{ type:String, required:true, unique:true },
  paymentId:String,
  amount:{ type:Number, required:true, min:1 },
  status:{ type:String, enum:['CREATED','SUCCESS','FAILED'] },
  invoicePath:String,
  activatedAt:Date,
  expiresAt:Date
},{timestamps:true}));
