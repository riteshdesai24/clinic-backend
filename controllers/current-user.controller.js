const User = require('../models/User');
const clinicApiResponse = require('../utils/clinicApiResponse');
const logger = require('../utils/logger');

exports.getCurrentUser = async (req, res) => {
  try {
    const user = req.user;
    const isClinicFounder = ['Owner', 'Owner and Doctor'].includes(user.role);
    const clinicOwnerId = isClinicFounder ? user._id : user.owner_id;
    const clinicOwner = isClinicFounder
      ? user
      : (clinicOwnerId
        ? await User.findById(clinicOwnerId).select(
          'clinicName plan planActivatedAt planExpiresAt trialState trialStartedAt phone email address1 address2 address3 country countryId state stateId city cityId pincode +logoContentType +logoContent'
        )
        : null);
    const logoOwner = clinicOwnerId
      ? await User.findById(clinicOwnerId).select('+logoContentType +logoContent')
      : null;

    return res.json(clinicApiResponse({
      user,
      clinicOwner,
      logoOwner,
      message: 'Profile loaded successfully'
    }));
  } catch (error) {
    logger.error('Get Current User Error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};
