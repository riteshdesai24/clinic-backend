const labels = {
  ADMIN: 'Owner',
  ADMIN_DOCTOR: 'Owner and Doctor',
  DOCTOR: 'Doctor',
  STAFF: 'Staff'
};

const profileRoleFor = (user) => user.profileRole || labels[user.role];

const withProfileRole = (user) => {
  const { role, ...data } = user.toObject ? user.toObject() : user;
  return { ...data, profileRole: profileRoleFor(user) };
};

module.exports = { profileRoleFor, withProfileRole };
