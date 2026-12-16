const crypto = require('crypto');
const Payment = require('../models/Payment');
const activateMembership = require('../utils/activateMembership');
const logger = require('../utils/logger');

exports.razorpayWebhook = async (req, res) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature) || !secret || !req.rawBody) {
      return res.status(400).json({ success: false, message: 'Webhook signature data is missing' });
    }

    const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    const signatureBuffer = Buffer.from(signature, 'hex');
    if (expectedBuffer.length !== signatureBuffer.length || !crypto.timingSafeEqual(expectedBuffer, signatureBuffer)) {
      return res.status(400).json({ success: false, message: 'Invalid webhook signature' });
    }

    if (req.body.event === 'payment.captured') {
      const capturedPayment = req.body.payload?.payment?.entity;
      if (typeof capturedPayment?.order_id !== 'string' || !capturedPayment.order_id) {
        return res.status(400).json({ success: false, message: 'Captured payment has no order ID' });
      }

      const payment = await Payment.findOne({ orderId: capturedPayment.order_id });
      if (!payment) return res.status(500).json({ success: false, message: 'Payment order is not recorded yet' });

      if (typeof capturedPayment.id !== 'string' || !capturedPayment.id ||
          capturedPayment.amount !== payment.amount || capturedPayment.currency !== 'INR') {
        return res.status(400).json({ success: false, message: 'Payment does not match the saved order' });
      }
      const capturedAt = Number.isFinite(req.body.created_at) && req.body.created_at > 0
        ? new Date(req.body.created_at * 1000)
        : new Date();
      await activateMembership(payment, capturedPayment.id, capturedAt);
    } else if (req.body.event === 'payment.failed') {
      const failedPayment = req.body.payload?.payment?.entity;
      if (typeof failedPayment?.order_id === 'string' && failedPayment.order_id) {
        await Payment.findOneAndUpdate(
          { orderId: failedPayment.order_id, status: { $ne: 'SUCCESS' } },
          {
            status: 'FAILED',
            ...(typeof failedPayment.id === 'string' && { paymentId: failedPayment.id })
          }
        );
      }
    }

    return res.json({ success: true, status: 'ok' });
  } catch (error) {
    logger.error('Razorpay webhook error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Could not process Razorpay webhook' });
  }
};
