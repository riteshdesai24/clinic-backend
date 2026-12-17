const User = require('../models/User');
const Clinic = require('../models/Clinic');

const addMonths = require('./addMonths');

module.exports = async (payment, paymentId, activatedAt = new Date()) => {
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

  const user = await User.findOneAndUpdate(
    {
      _id: payment.clinicId,
      role: { $in: ['ADMIN', 'ADMIN_DOCTOR'] },
      $or: [{ trialState: 'ACTIVE' }, { planActivatedAt: null }, { planActivatedAt: { $lte: payment.activatedAt } }]
    },
    {
      $set: {
        plan: payment.plan,
        planActivatedAt: payment.activatedAt,
        planExpiresAt: payment.expiresAt
      },
      $unset: { trialState: 1 }
    },
    { returnDocument: 'after', runValidators: true }
  );

  if (!user) {
    // A delayed callback must never restore an older paid plan.
    const current = await User.findOne({ _id: payment.clinicId, role: { $in: ['ADMIN', 'ADMIN_DOCTOR'] } });
    if (current) return { payment, user: current };
    throw new Error(`Clinic admin not found for payment ${payment.orderId}`);
  }

  // Keep membership in sync for accounts with an existing Clinic document.
  await Clinic.updateOne(
    {
      ownerUserId: user._id,
      $or: [{ planActivatedAt: null }, { planActivatedAt: { $lte: payment.activatedAt } }, { plan: 'FREE' }]
    },
    {
      $set: {
        plan: payment.plan,
        planActivatedAt: payment.activatedAt,
        planExpiresAt: payment.expiresAt
      }
    }
  );

  return { payment, user };
};
