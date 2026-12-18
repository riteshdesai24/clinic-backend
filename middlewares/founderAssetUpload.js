const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');

const uploadDirectory = path.resolve(process.env.FOUNDER_UPLOAD_DIR || path.join(__dirname, '..', 'uploads', 'founder'));
fs.mkdirSync(uploadDirectory, { recursive: true });

const extensionByMime = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp'
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, uploadDirectory),
    filename: (_req, file, callback) => callback(null, `${crypto.randomUUID()}${extensionByMime[file.mimetype] || ''}`)
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 2 },
  fileFilter: (_req, file, callback) => {
    if (!extensionByMime[file.mimetype]) return callback(new Error('Only PNG, JPEG, and WebP images are allowed'));
    callback(null, true);
  }
}).fields([
  { name: 'profilePic', maxCount: 1 },
  { name: 'clinicLogo', maxCount: 1 }
]);

module.exports = (req, res, next) => upload(req, res, (error) => {
  if (error) return res.status(400).json({ success: false, message: error.message });
  next();
});
