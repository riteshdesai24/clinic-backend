const crypto = require('crypto');
const Payment = require('../models/Payment');
const activateMembership = require('../utils/activateMembership');
const logger = require('../utils/logger');

exports.razorpayWebhook = async (req, res) => {
  try {
    if(req.headers.authorization) return res.status(403).json({success:false,message:'Provider signatures only'});
    const signature = req.headers['x-razorpay-signature'];
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature) || !secret || !req.rawBody) {
      return res.status(401).json({ success: false, message: 'Webhook signature data is missing' });
    }

    const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    const signatureBuffer = Buffer.from(signature, 'hex');
    if (expectedBuffer.length !== signatureBuffer.length || !crypto.timingSafeEqual(expectedBuffer, signatureBuffer)) {
      return res.status(401).json({ success: false, message: 'Invalid webhook signature' });
    }

    const event=req.body.event;
    if (['payment.captured','payment.failed'].includes(event)) {
      const entity=req.body.payload?.payment?.entity;
      if (!entity || ![entity.id,entity.order_id].every(v=>typeof v==='string' && v.length>0 && v.length<=255))
        return res.status(400).json({success:false,message:'Invalid payment identifiers'});
      const digest=crypto.createHash('sha256').update(req.rawBody).digest('hex');
      const {transaction}=require('../db/mysql');
      const result=await transaction(async cx=>{
        const [[order]]=await cx.execute('SELECT _id,owner_id,amount FROM payments WHERE orderId=? FOR UPDATE',[entity.order_id]);
        if(!order) return 404;
        if(entity.amount!==order.amount || entity.currency!=='INR') return 400;
        try{
          await cx.execute('INSERT INTO webhook_events (event_digest,owner_id,order_id,event_type,provider_payment) VALUES (?,?,?,?,?)',
            [digest,order.owner_id,entity.order_id,event,entity.id]);
        }catch(error){if(error.code==='ER_DUP_ENTRY')return 200;throw error;}
        const payment=await Payment.findById(order._id);
        if(payment.status==='SUCCESS')return 200;
        if(event==='payment.captured'){
          const when=Number.isSafeInteger(req.body.created_at)&&req.body.created_at>0?new Date(req.body.created_at*1000):new Date();
          await activateMembership(payment,entity.id,when);
        }else await Payment.updateOne({_id:order._id,status:{NE:'SUCCESS'}},{SET:{status:'FAILED',paymentId:entity.id}});
        return 200;
      });
      if(result!==200)return res.status(result).json({success:false,message:'Payment does not match the saved order'});
    }
    return res.json({ success: true, status: 'ok' });
  } catch (error) {
    logger.error('Razorpay webhook error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Could not process Razorpay webhook' });
  }
};
