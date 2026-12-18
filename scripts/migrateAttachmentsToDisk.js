require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Attachment = require('../models/Attachment');
let pool;

const uploadDirectory = path.resolve(process.env.DOCUMENT_UPLOAD_DIR || path.join(__dirname, '..', 'uploads', 'documents'));

const extensionFor = (contentType) => ({
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'text/csv': '.csv',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'text/plain': '.txt'
}[contentType] || '.bin');

const run = async () => {
  pool = await require('../db/mysql').connect();
  fs.mkdirSync(uploadDirectory, { recursive: true });
  const cursor = await Attachment.find({ content: { NE: null }, storageKey: null }).select('+content');
  let migrated = 0;

  for await (const attachment of cursor) {
    const storageKey = `${crypto.randomUUID()}${extensionFor(attachment.contentType)}`;
    const binary = attachment.content?.value ? attachment.content.value(true) : attachment.content;
    await fs.promises.writeFile(path.join(uploadDirectory, storageKey), Buffer.from(binary));
    try {
      await Attachment.updateOne(
        { _id: attachment._id, storageKey: null },
        { SET: { storageKey }, CLEAR: { content: '' } }
      );
      migrated += 1;
    } catch (error) {
      await fs.promises.unlink(path.join(uploadDirectory, storageKey)).catch(() => {});
      throw error;
    }
  }

  console.log(`Migrated ${migrated} attachments to disk.`);
};

run()
  .catch((error) => {
    console.error('Attachment disk migration failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => pool?.end());
