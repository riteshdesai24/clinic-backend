const User = require('../models/User');

const imageFromDataUri = (value) => {
  if (typeof value !== 'string') return { error: 'profilePic must be an image data URI' };
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return { error: 'profilePic must be a base64 PNG, JPEG, or WebP image' };
  const content = Buffer.from(match[2], 'base64');
  if (!content.length || content.length > 5 * 1024 * 1024 || content.toString('base64') !== match[2]) {
    return { error: 'Profile picture must be a valid image no larger than 5 MB' };
  }
  return { contentType: match[1], content };
};

const withProfilePic = async (doctor) => {
  const image = await User.findById(doctor._id).select('+profilePicContentType +profilePicContent');
  const result = doctor.toObject();
  delete result.profilePicContent;
  delete result.profilePicContentType;
  result.profilePic = image?.profilePicContent && image?.profilePicContentType
    ? `data:${image.profilePicContentType};base64,${image.profilePicContent.toString('base64')}`
    : null;
  return result;
};

exports.getCurrent = async (req, res) => {
  try {
    const doctor = await User.findOne({ _id: req.user._id, role: 'ADMIN_DOCTOR' }).select('+profilePicContentType +profilePicContent');
    if (!doctor) return res.status(404).json({ success: false, message: 'Admin doctor not found' });
    return res.json({ success: true, adminDoctor: await withProfilePic(doctor) });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to get admin doctor' });
  }
};

exports.updateCurrent = async (req, res) => {
  try {
    const doctor = await User.findOne({ _id: req.user._id, role: 'ADMIN_DOCTOR' });
    if (!doctor) return res.status(404).json({ success: false, message: 'Admin doctor not found' });

    const allowed = ['firstName', 'lastName', 'staffname', 'phone', 'phone2', 'email', 'uniqueId', 'specialization'];
    const fields = Object.keys(req.body).filter((field) => allowed.includes(field));
    const hasProfilePic = Object.hasOwn(req.body, 'profilePic');
    if (!fields.length && !hasProfilePic) {
      return res.status(400).json({ success: false, message: 'Provide admin doctor fields or profilePic to update' });
    }
    for (const field of fields) {
      if (typeof req.body[field] !== 'string') {
        return res.status(400).json({ success: false, message: `${field} must be a string` });
      }
      const value = req.body[field].trim();
      if (['firstName', 'lastName', 'staffname', 'email'].includes(field) && !value) {
        return res.status(400).json({ success: false, message: `${field} cannot be empty` });
      }
      doctor[field] = field === 'email' ? value.toLowerCase() : value;
    }
    if (fields.includes('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(doctor.email)) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }
    if ((fields.includes('firstName') || fields.includes('lastName')) && !fields.includes('staffname')) {
      doctor.staffname = [doctor.firstName, doctor.lastName].filter(Boolean).join(' ');
    }
    if (hasProfilePic) {
      if (req.body.profilePic === null || req.body.profilePic === '') {
        doctor.profilePicContent = undefined;
        doctor.profilePicContentType = undefined;
        doctor.profilePicUpdatedAt = undefined;
      } else {
        const image = imageFromDataUri(req.body.profilePic);
        if (image.error) return res.status(400).json({ success: false, message: image.error });
        doctor.profilePicContentType = image.contentType;
        doctor.profilePicContent = image.content;
        doctor.profilePicUpdatedAt = new Date();
      }
    }
    await doctor.save();
    return res.json({ success: true, message: 'Admin doctor updated successfully', adminDoctor: await withProfilePic(doctor) });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: 'Email already exists' });
    return res.status(500).json({ success: false, message: 'Unable to update admin doctor' });
  }
};

exports.deleteCurrent = async (req, res) => {
  try {
    const doctor = await User.findOneAndUpdate(
      { _id: req.user._id, role: 'ADMIN_DOCTOR' },
      { $set: { isActive: false }, $inc: { tokenVersion: 1 } },
      { returnDocument: 'after' }
    );
    if (!doctor) return res.status(404).json({ success: false, message: 'Admin doctor not found' });
    return res.json({ success: true, message: 'Admin doctor deactivated successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to deactivate admin doctor' });
  }
};
