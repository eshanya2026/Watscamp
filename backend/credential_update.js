// Run from the project root with: node backend/credential_update.js
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

try {
  const fromContainer = process.argv.includes('--from-env');
  if (!fromContainer) {
    const env = dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), override: true });
    if (env.error) throw new Error('Could not read the project .env file');
    if (!env.parsed?.MONGODB_URI) throw new Error('Set MONGODB_URI in the project .env file');
  }
  if (!process.env.MONGODB_URI) throw new Error('Set MONGODB_URI in the backend environment');

  const { syncStaffCredentials } = fromContainer
    ? await import('./dist/scripts/seed.js')
    : await (await import('tsx/esm/api')).tsImport('./src/scripts/seed.ts', import.meta.url);
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  const { created, updated } = await syncStaffCredentials({
    requireAll: true,
    createMissing: process.argv.includes('--create-missing'),
  });
  console.log(`Checked 4 staff logins. Created ${created}, updated ${updated} in MongoDB.`);
} catch (error) {
  // Database driver errors can include connection details.
  const message = /^(Configure |Set |Could not read |Staff login )/.test(error.message)
    ? error.message
    : error.code === 11000
      ? 'A configured email already belongs to another account.'
      : 'Could not finish the credential update. Check MongoDB connectivity and write access.';
  console.error(message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
