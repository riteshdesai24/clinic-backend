require('dotenv').config();
const mongoose = require('mongoose');

const dropNonPartialUniqueIndex = async (collection, field) => {
  const indexes = await collection.indexes();
  for (const index of indexes) {
    if (index.key?.[field] === 1 && index.unique && !index.partialFilterExpression && !index.sparse) {
      await collection.dropIndex(index.name);
    }
  }
};

const run = async () => {
  mongoose.set('autoIndex', false);
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const users = mongoose.connection.collection('users');
  const clinics = mongoose.connection.collection('clinics');

  await dropNonPartialUniqueIndex(users, 'email');
  await dropNonPartialUniqueIndex(clinics, 'email');
  await users.updateMany(
    { role: { $in: ['ADMIN', 'ADMIN_DOCTOR'] } },
    { $set: { role: 'ADMIN', isDoctorListVisible: true } }
  );
  const adminCursor = users.find({ role: 'ADMIN' });
  for await (const admin of adminCursor) {
    const clinic = await clinics.findOne({ ownerUserId: admin._id });
    if (!clinic) continue;
    const address = clinic.address || {};
    const set = {};
    if (!admin.clinicName && clinic.name) set.clinicName = clinic.name;
    if (!admin.phone && clinic.phone) set.phone = clinic.phone;
    if (!admin.address && address.street) set.address = address.street;
    if (!admin.city && address.city) set.city = address.city;
    if (!admin.state && address.state) set.state = address.state;
    if (!admin.country && address.country) set.country = address.country;
    if (!admin.pincode && (clinic.pincode || address.zip)) set.pincode = clinic.pincode || address.zip;
    if (!admin.clinicLogo && clinic.clinicLogo) set.clinicLogo = clinic.clinicLogo;
    if (Object.keys(set).length) await users.updateOne({ _id: admin._id }, { $set: set });
    await clinics.updateOne(
      { _id: clinic._id },
      { $unset: { name: '', phone: '', email: '', address: '', pincode: '', clinicLogo: '' } }
    );
  }
  await users.createIndex({ email: 1 }, {
    unique: true,
    partialFilterExpression: { email: { $type: 'string' } }
  });
  await clinics.createIndex({ email: 1 }, {
    unique: true,
    partialFilterExpression: { email: { $type: 'string' } }
  });
  await users.createIndex({ phone: 1 }, {
    unique: true,
    partialFilterExpression: { role: 'ADMIN', phone: { $type: 'string' } }
  });
  console.log('Unified Admin indexes are ready.');
};

run()
  .catch((error) => {
    console.error('Unified Admin index migration failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => mongoose.disconnect());
