const { createHash } = require('node:crypto');
const User = require('../models/User');
const Clinic = require('../models/Clinic');
const addMonths = require('./addMonths');

exports.newTrial = (email, phone, now = new Date()) => ({
  plan: 'PLATINUM',
  planActivatedAt: now,
  planExpiresAt: addMonths(now, 1),
  trialStartedAt: now,
  trialState: 'ACTIVE',
  trialKeys: [email, phone].map(value => createHash('sha256').update(value).digest('hex'))
});

exports.expireTrial = async owner => {
  if (owner?.trialState !== 'ACTIVE' || owner.planExpiresAt > new Date()) return;
  // Only expire the exact trial we read. A concurrent upgrade clears trialState.
  const result = await User.updateOne({
    _id: owner._id, trialState: 'ACTIVE', plan: 'PLATINUM', planExpiresAt: owner.planExpiresAt
  }, { $set: { plan: 'FREE', trialState: 'EXPIRED' } });
  if (result.modifiedCount) {
    owner.plan = 'FREE';
    owner.trialState = 'EXPIRED';
    await Clinic.updateOne({
      ownerUserId: owner._id, plan: 'PLATINUM', planExpiresAt: owner.planExpiresAt
    }, { $set: { plan: 'FREE' } });
  } else {
    const current = await User.findById(owner._id).select('plan planActivatedAt planExpiresAt trialState');
    if (!current) throw new Error('Missing clinic owner');
    for (const key of ['plan', 'planActivatedAt', 'planExpiresAt', 'trialState']) owner[key] = current[key];
  }
};

exports.membership = owner => {
  if (!owner) return null;
  const expiresAt = owner.planExpiresAt || null;
  const remainingDays = expiresAt ? Math.max(0, Math.ceil((expiresAt - Date.now()) / 86400000)) : null;
  return {
    plan: owner.plan,
    isTrial: owner.trialState === 'ACTIVE',
    status: remainingDays === 0 ? 'EXPIRED' : 'ACTIVE',
    activatedAt: owner.planActivatedAt || null,
    expiresAt,
    remainingDays,
    trialUsed: Boolean(owner.trialStartedAt)
  };
};
