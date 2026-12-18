const clinicFounderRoles = ['Owner', 'Owner and Doctor'];
const isClinicFounderRole = (role) => clinicFounderRoles.includes(role);

module.exports = { clinicFounderRoles, isClinicFounderRole };
