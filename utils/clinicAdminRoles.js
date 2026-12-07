const clinicAdminRoles = ['ADMIN', 'ADMIN_DOCTOR'];
const isClinicAdminRole = (role) => clinicAdminRoles.includes(role);

module.exports = { clinicAdminRoles, isClinicAdminRole };
