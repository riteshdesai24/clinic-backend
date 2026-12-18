const profileRoleFor = user => user.role;
function withProfileRole(user) {
  const data = user.toObject ? user.toObject() : user;
  return {...data,profileRole:data.role};
}
module.exports = {profileRoleFor,withProfileRole};
