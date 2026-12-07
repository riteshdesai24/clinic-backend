const STAFF_FIELDS = [
  'staffname', 'firstName', 'lastName', 'dateOfBirth', 'gender', 'email', 'phone',
  'address', 'city', 'state', 'postalCode', 'country', 'emergencyContactName',
  'emergencyContactPhone', 'emergencyRelationship', 'specialization',
  'registrationNumber', 'secondarySpecialization', 'licenseExpiryDate',
  'qualifications', 'yearsExperience', 'education', 'certifications', 'profession',
  'department', 'position', 'consultationFee', 'professionalBio', 'employmentType',
  'joiningDate', 'employeeId', 'employmentStatus', 'username', 'accessLevel',
  'accountStatus', 'profileRole'
];

const readTeamMemberFields = (body) => {
  const fields = Object.fromEntries(
    STAFF_FIELDS.filter((field) => Object.hasOwn(body, field))
      .map((field) => [field, body[field]])
  );
  for (const field of ['dateOfBirth', 'licenseExpiryDate', 'joiningDate', 'yearsExperience', 'consultationFee']) {
    if (fields[field] === '') fields[field] = null;
  }
  return fields;
};

module.exports = readTeamMemberFields;
