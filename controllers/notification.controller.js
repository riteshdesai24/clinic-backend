const { validId } = require('../db/id');
const Notification = require('../models/Notification');
const logger = require('../utils/logger');

exports.listMyNotifications = async (req, res) => {
  try {
    const query = { owner_id: req.owner_id, userId: req.user._id };
    if (req.query.unread === 'true') query.isRead = false;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const [data, unreadCount] = await Promise.all([
      Notification.find(query).sort({ createdAt: -1, _id: -1 }).limit(limit).lean(),
      Notification.count({ owner_id: req.owner_id, userId: req.user._id, isRead: false }),
    ]);
    return res.json({ success: true, unreadCount, count: data.length, data });
  } catch (err) {
    logger.error('List Notifications Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.markNotificationRead = async (req, res) => {
  try {
    if (!validId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification ID' });
    }
    const updated = await Notification.findOneAndUpdate(
      { _id: req.params.id, owner_id: req.owner_id, userId: req.user._id },
      { SET: { isRead: true } },
      { returnDocument: 'after' }
    );
    if (!updated) return res.status(404).json({ success: false, message: 'Notification not found' });
    return res.json({ success: true, data: updated });
  } catch (err) {
    logger.error('Mark Notification Read Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

exports.markAllRead = async (req, res) => {
  try {
    await Notification.updateMany(
      { owner_id: req.owner_id, userId: req.user._id, isRead: false },
      { SET: { isRead: true } }
    );
    return res.json({ success: true, message: 'All notifications marked as read' });
  } catch (err) {
    logger.error('Mark All Notifications Read Error', { error: err.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
