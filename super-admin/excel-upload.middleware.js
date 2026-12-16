const multer = require('multer');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 }
});

module.exports = (req, res, next) => upload.single('file')(req, res, (error) => {
  if (error) {
    const tooLarge = error.code === 'LIMIT_FILE_SIZE';
    return res.status(tooLarge ? 413 : 400).json({
      success: false,
      message: tooLarge ? 'Excel file must be 10 MB or smaller' : error.message
    });
  }
  next();
});
