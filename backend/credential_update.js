// Run from the project root with: node backend/credential_update.js
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { tsImport } from 'tsx/esm/api';

try {
  const env = dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), override: true });
  if (env.error) throw new Error('Could not read the project .env file');
  if (!env.parsed?.MONGODB_URI) throw new Error('Set MONGODB_URI in the project .env file');

  const { syncStaffCredentials } = await tsImport('./src/scripts/seed.ts', import.meta.url);
  await mongoose.connect(env.parsed.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const updated = await syncStaffCredentials(true);
  console.log(`Checked 4 staff logins. Updated ${updated} in MongoDB.`);
} catch (error) {
  // Database driver errors can include connection details.
  const message = /^(Configure |Set |Could not read |Staff login |Missing or inactive )/.test(error.message)
    ? error.message
    : error.code === 11000
      ? 'A configured email already belongs to another account.'
      : 'Could not finish the credential update. Check MongoDB connectivity and write access.';
  console.error(message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
