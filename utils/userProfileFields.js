const { decodeDropdownCode } = require('./dropdownCodes');

const textFields = [
  'center', 'title', 'firstName', 'middleNames', 'lastName',
  'gender', 'phone2', 'phoneCountryCode', 'phone2CountryCode', 'workEmail',
  'profileRole', 'registrationNumber', 'registrationAuthority', 'qualifications',
  'specialization', 'professionalBio',
  'whatsapp', 'website'
];
const flags = [
  'isConsultant', 'isOrthodontist', 'isTeleCaller', 'isMarketing', 'isAccountant',
  'loginEnabled', 'mobileAppAccessEnabled'
];
const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const timeFields = ['openingTime', 'breakStart', 'breakEnd', 'closingTime'];
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

const isValidAssetUrl = (value) => {
  if (typeof value !== 'string') return false;
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

const readBoolean = (value, field) => {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`${field} must be a boolean`);
};

const readObject = (value, field) => {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw new Error(`${field} must be an object`); }
  }
  if (!isObject(value)) throw new Error(`${field} must be an object`);
  return value;
};

const readWeek = (value, field) => {
  const week = readObject(value, field);
  return Object.fromEntries(Object.entries(week).map(([day, value]) => {
    if (!days.includes(day)) throw new Error(`${field} contains an invalid day`);
    const row = readObject(value, `${field}.${day}`);
    const schedule = { working: readBoolean(row.working, `${field}.${day}.working`) };
    for (const time of timeFields) {
      const entry = row[time];
      if (entry === undefined || entry === null || entry === '') continue;
      if (typeof entry !== 'string' || !timePattern.test(entry)) {
        throw new Error(`${field}.${day}.${time} must use 24-hour HH:MM format`);
      }
      schedule[time] = entry;
    }
    const { working, openingTime, closingTime, breakStart, breakEnd } = schedule;
    if (working && (!openingTime || !closingTime || openingTime >= closingTime)) {
      throw new Error(`${field}.${day} requires opening and closing times in order`);
    }
    if (Boolean(breakStart) !== Boolean(breakEnd) ||
        (breakStart && (!openingTime || !closingTime || breakStart < openingTime ||
          breakStart >= breakEnd || breakEnd > closingTime))) {
      throw new Error(`${field}.${day} requires both break times within working hours`);
    }
    return [day, schedule];
  }));
};

const readUserProfileFields = (body) => {
  const updates = {};
  for (const field of textFields) {
    if (!Object.hasOwn(body, field)) continue;
    if (typeof body[field] !== 'string') throw new Error(`${field} must be a string`);
    const value = body[field].trim();
    if (['firstName', 'lastName'].includes(field) && !value) throw new Error(`${field} cannot be empty`);
    if (field === 'workEmail' && value && !emailPattern.test(value)) throw new Error('Invalid work email format');
    if (field.endsWith('CountryCode') && value && !/^\+[1-9]\d{0,2}$/.test(value)) {
      throw new Error(`${field} must be a calling code such as +91`);
    }
    if (field === 'phone2' && value && !/^\d+$/.test(value)) {
      throw new Error('phone2 must contain only digits');
    }
    updates[field] = field === 'workEmail' ? value.toLowerCase() : decodeDropdownCode(field, value);
  }
  for (const field of flags) {
    if (!Object.hasOwn(body, field)) continue;
    updates[field] = readBoolean(body[field], field);
  }

  if (Object.hasOwn(body, 'dateOfBirth')) {
    const value = body.dateOfBirth;
    if (value === null || value === '') updates.dateOfBirth = null;
    else {
      const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T00:00:00\.000Z)?$/.test(value)
        ? new Date(value)
        : null;
      if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) {
        throw new Error('dateOfBirth must be a valid YYYY-MM-DD date');
      }
      updates.dateOfBirth = date;
    }
  }
  if (Object.hasOwn(body, 'yearsExperience')) {
    const value = body.yearsExperience;
    const years = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value;
    if (value === null || value === '') updates.yearsExperience = null;
    else if (typeof years !== 'number' || !Number.isFinite(years) || years < 0) {
      throw new Error('yearsExperience must be a non-negative number');
    } else updates.yearsExperience = years;
  }
  if (Object.hasOwn(body, 'workingHours')) updates.workingHours = readWeek(body.workingHours, 'workingHours');
  for (const field of ['specialWorkingHours1', 'specialWorkingHours2']) {
    if (!Object.hasOwn(body, field)) continue;
    const value = readObject(body[field], field);
    updates[`${field}.enabled`] = readBoolean(value.enabled, `${field}.enabled`);
    if (Object.hasOwn(value, 'workingHours')) {
      updates[`${field}.workingHours`] = readWeek(value.workingHours, `${field}.workingHours`);
    }
  }
  return updates;
};

const profileFields = [
  ...textFields, ...flags, 'dateOfBirth', 'yearsExperience', 'workingHours',
  'specialWorkingHours1', 'specialWorkingHours2'
];

module.exports = { days, timeFields, timePattern, profileFields, isValidAssetUrl, readUserProfileFields };
