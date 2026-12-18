const Clinic = require('../models/Clinic');
const User = require('../models/User');

const clinicView = async (clinic) => {
  const logo = await Clinic.findById(clinic._id).select('+logoContentType +logoContent');
  const result = clinic.toObject();
  result.logo = logo?.logoContent && logo?.logoContentType
    ? `data:${logo.logoContentType};base64,${logo.logoContent.toString('base64')}`
    : null;
  return result;
};

const imageFromDataUri = (value) => {
  if (typeof value !== 'string') return { error: 'logo must be an image data URI' };
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return { error: 'logo must be a base64 PNG, JPEG, or WebP image' };
  const content = Buffer.from(match[2], 'base64');
  if (!content.length || content.length > 5 * 1024 * 1024 || content.toString('base64') !== match[2]) {
    return { error: 'Logo must be a valid image no larger than 5 MB' };
  }
  return { contentType: match[1], content };
};

const getOwnedClinic = async (user) => Clinic.findOne({
  OR: [
    { _id: user.clinicRecordId },
    { ownerUserId: user._id }
  ]
});

exports.getCurrent = async (req, res) => {
  try {
    const clinic = await getOwnedClinic(req.user);
    if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
    return res.json({ success: true, clinic: await clinicView(clinic) });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to get clinic' });
  }
};

exports.updateCurrent = async (req, res) => {
  try {
    const clinic = await getOwnedClinic(req.user);
    if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });

    const allowed = ['name', 'phone', 'email', 'address', 'pincode'];
    const updates = Object.keys(req.body).filter((field) => allowed.includes(field));
    const hasLogo = Object.hasOwn(req.body, 'logo');
    if (!updates.length && !hasLogo) {
      return res.status(400).json({ success: false, message: 'Provide clinic fields or logo to update' });
    }
    for (const field of updates) {
      if (field === 'address') {
        if (!req.body.address || typeof req.body.address !== 'object' || Array.isArray(req.body.address)) {
          return res.status(400).json({ success: false, message: 'address must be an object' });
        }
        const currentAddress = clinic.address?.toObject?.() || clinic.address || {};
        const nextAddress = { ...currentAddress };
        for (const subField of ['street', 'city', 'state', 'zip', 'country']) {
          if (!Object.hasOwn(req.body.address, subField)) continue;
          if (typeof req.body.address[subField] !== 'string') {
            return res.status(400).json({ success: false, message: `address.${subField} must be a string` });
          }
          nextAddress[subField] = req.body.address[subField].trim();
        }
        clinic.address = nextAddress;
      } else {
        if (typeof req.body[field] !== 'string') {
          return res.status(400).json({ success: false, message: `${field} must be a string` });
        }
        const value = req.body[field].trim();
        if (field === 'name' && !value) return res.status(400).json({ success: false, message: 'name cannot be empty' });
        if (field === 'email') {
          const email = value.toLowerCase();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'Invalid email format' });
          }
          clinic.email = email;
        } else clinic[field] = value;
      }
    }
    if (hasLogo) {
      if (req.body.logo === null || req.body.logo === '') {
        clinic.logoContent = undefined;
        clinic.logoContentType = undefined;
        clinic.logoUpdatedAt = undefined;
      } else {
        const image = imageFromDataUri(req.body.logo);
        if (image.error) return res.status(400).json({ success: false, message: image.error });
        clinic.logoContentType = image.contentType;
        clinic.logoContent = image.content;
        clinic.logoUpdatedAt = new Date();
      }
    }
    await clinic.save();
    return res.json({ success: true, message: 'Clinic updated successfully', clinic: await clinicView(clinic) });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: 'Clinic email already exists' });
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ success: false, message: error.message });
    }
    return res.status(500).json({ success: false, message: 'Unable to update clinic' });
  }
};

exports.deleteCurrent = async (req, res) => {
  try {
    const clinic = await getOwnedClinic(req.user);
    if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
    clinic.isActive = false;
    await clinic.save();
    await User.updateOne({ _id: clinic.ownerUserId }, { SET: { isActive: false }, INCREMENT: { tokenVersion: 1 } });
    return res.json({ success: true, message: 'Clinic deactivated successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Unable to deactivate clinic' });
  }
};
