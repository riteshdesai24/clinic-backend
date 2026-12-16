const mongoose = require('mongoose');
const Plan = require('../models/Plan');
const logger = require('../utils/logger');

const readPlanFields = (body, creating = false) => {
  const allowed = ['name', 'price', 'description', 'features', 'durationMonths', 'staffAllowed'];
  const payload = Object.fromEntries(
    allowed.filter((field) => Object.hasOwn(body, field)).map((field) => [field, body[field]])
  );
  if (creating || Object.hasOwn(payload, 'name')) {
    if (typeof payload.name !== 'string' || !payload.name.trim()) {
      return { error: 'Plan name is required' };
    }
    payload.name = payload.name.trim().toUpperCase();
  }
  if (creating && !Object.hasOwn(payload, 'price')) {
    return { error: 'Plan price is required' };
  }
  if (Object.hasOwn(payload, 'price') && (typeof payload.price !== 'number' || !Number.isInteger(payload.price) || payload.price < 0)) {
    return { error: 'Plan price must be a non-negative whole number' };
  }
  if (Object.hasOwn(payload, 'description') && typeof payload.description !== 'string') {
    return { error: 'Plan description must be a string' };
  }
  if (Object.hasOwn(payload, 'features') && (!Array.isArray(payload.features) || payload.features.some((f) => typeof f !== 'string'))) {
    return { error: 'Plan features must be an array of strings' };
  }
  if (Object.hasOwn(payload, 'durationMonths') && (typeof payload.durationMonths !== 'number' || !Number.isInteger(payload.durationMonths) || payload.durationMonths < 1 || payload.durationMonths > 36)) {
    return { error: 'Plan duration must be a whole number between 1 and 36' };
  }
  if (Object.hasOwn(payload, 'staffAllowed') && typeof payload.staffAllowed !== 'boolean') {
    return { error: 'staffAllowed must be a boolean' };
  }
  return { payload };
};

/**
 * =====================================================
 * CREATE PLAN
 * =====================================================
 */
exports.create = async (req, res) => {
  try {
    const { payload, error } = readPlanFields(req.body, true);
    if (error) return res.status(400).json({ success: false, message: error });
    const plan = await Plan.create(payload);

    return res.status(201).json({
      success: true,
      message: 'Plan created successfully',
      data: plan
    });
  } catch (error) {
    logger.error('Create Plan Error', { error: error.message });

    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'Plan already exists'
      });
    }

    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ success: false, message: error.message });
    }

    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * =====================================================
 * LIST PLANS
 * =====================================================
 */
exports.list = async (req, res) => {
  try {
    const query = Plan.find().sort({ createdAt: -1, _id: -1 });
    if (req.query.page !== undefined || req.query.limit !== undefined) {
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
      const [data, count] = await Promise.all([
        query.skip((page - 1) * limit).limit(limit),
        Plan.countDocuments()
      ]);
      return res.json({ success: true, page, limit, count, totalPages: Math.ceil(count / limit), data });
    }
    const plans = await query;

    return res.json({
      success: true,
      message: 'Plans fetched successfully',
      data: plans
    });
  } catch (error) {
    logger.error('List Plan Error', { error: error.message });
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * =====================================================
 * GET PLAN DETAIL
 * =====================================================
 */
exports.getById = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid plan ID' });
    }
    const plan = await Plan.findById(req.params.id);

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: 'Plan not found'
      });
    }

    return res.json({
      success: true,
      data: plan
    });
  } catch (error) {
    logger.error('Get Plan Error', { error: error.message });
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * =====================================================
 * UPDATE PLAN
 * =====================================================
 */
exports.update = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid plan ID' });
    }
    const { payload, error } = readPlanFields(req.body, false);
    if (error) return res.status(400).json({ success: false, message: error });
    if (!Object.keys(payload).length) {
      return res.status(400).json({ success: false, message: 'No updatable plan fields provided' });
    }

    const plan = await Plan.findByIdAndUpdate(
      req.params.id,
      payload,
      { returnDocument: 'after', runValidators: true }
    );

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: 'Plan not found'
      });
    }

    return res.json({
      success: true,
      message: 'Plan updated successfully',
      data: plan
    });
  } catch (error) {
    logger.error('Update Plan Error', { error: error.message });
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: 'Plan already exists' });
    }
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ success: false, message: error.message });
    }
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

/**
 * =====================================================
 * DELETE PLAN
 * =====================================================
 */
exports.remove = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid plan ID' });
    }
    const plan = await Plan.findByIdAndDelete(req.params.id);

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: 'Plan not found'
      });
    }

    return res.json({
      success: true,
      message: 'Plan deleted successfully'
    });
  } catch (error) {
    logger.error('Delete Plan Error', { error: error.message });
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};
