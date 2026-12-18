const User = require('../models/User');
const Clinic = require('../models/Clinic');

const addMonths = require('./addMonths');

module.exports = async (saved, paymentId, activatedAt = new Date()) => require('../db/mysql').transaction(async cx=>{
  await cx.execute('SELECT _id FROM payments WHERE _id=? AND owner_id=? FOR UPDATE',[saved._id,saved.owner_id]);
  const payment=await require('../models/Payment').findOne({_id:saved._id,owner_id:saved.owner_id});
  if(!payment)throw Error('Unknown order');
  if (payment.status !== 'SUCCESS') {
    payment.status = 'SUCCESS';
    payment.paymentId = paymentId || payment.paymentId;
    payment.activatedAt = activatedAt;
    payment.durationMonths = payment.durationMonths || 1;
    payment.expiresAt = addMonths(payment.activatedAt, payment.durationMonths);
    await payment.save();
  } else if (!payment.activatedAt || !payment.expiresAt) {
    payment.paymentId = payment.paymentId || paymentId;
    payment.activatedAt = payment.activatedAt || payment.createdAt || activatedAt;
    payment.durationMonths = payment.durationMonths || 1;
    payment.expiresAt = payment.expiresAt || addMonths(payment.activatedAt, payment.durationMonths);
    await payment.save();
  } else if (!payment.paymentId && paymentId) {
    payment.paymentId = paymentId;
    await payment.save();
  }

  Object.assign(saved, payment);
  const user = await User.findOneAndUpdate(
    {
      _id: payment.owner_id,
      role: { IN: ['Owner', 'Owner and Doctor'] },
      OR: [{ trialState: 'ACTIVE' }, { planActivatedAt: null }, { planActivatedAt: { LTE: payment.activatedAt } }]
    },
    {
      SET: {
        plan: payment.plan,
        planActivatedAt: payment.activatedAt,
        planExpiresAt: payment.expiresAt
      },
      CLEAR: { trialState: 1 }
    },
    { returnDocument: 'after', runValidators: true }
  );

  if (!user) {
    // A delayed callback must never restore an older paid plan.
    const current = await User.findOne({ _id: payment.owner_id, role: { IN: ['Owner', 'Owner and Doctor'] } });
    if (current) return { payment, user: current };
    throw new Error(`Clinic founder not found for payment ${payment.orderId}`);
  }

  // Keep membership in sync for accounts with an existing Clinic document.
  await Clinic.updateOne(
    {
      ownerUserId: user._id,
      OR: [{ planActivatedAt: null }, { planActivatedAt: { LTE: payment.activatedAt } }, { plan: 'FREE' }]
    },
    {
      SET: {
        plan: payment.plan,
        planActivatedAt: payment.activatedAt,
        planExpiresAt: payment.expiresAt
      }
    }
  );

  return { payment, user };
});
