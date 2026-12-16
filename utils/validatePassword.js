const validatePassword = (password) => {
  const regex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&]).{8,}$/;
  return typeof password === 'string' && Buffer.byteLength(password) <= 72 && regex.test(password);
};

module.exports = validatePassword;