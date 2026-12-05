import mongoose from 'mongoose';
import env from './env.js';

const connectDB = async () => {
  try {
    const conn = await mongoose.connect(env.mongoUri);
    console.log(`✅ MongoDB connected: ${conn.connection.host}/${conn.connection.name}`);
    // One-off: map old sales enquiry statuses to the Odoo-style stages
    const enquiries = conn.connection.collection('salesenquiries');
    await enquiries.updateMany({ status: 'quoted' }, { $set: { status: 'proposition' } });
    await enquiries.updateMany({ status: 'confirmed' }, { $set: { status: 'won' } });
    // One-off (Phase 1 enquiries): contact messages saved before enquiry tracking get a source
    // and an enquiry status from their Odoo state. Matches only records without `source`.
    const messages = conn.connection.collection('messages');
    await messages.updateMany({ source: { $exists: false }, odooId: { $ne: null } }, { $set: { source: 'legacy', enquiryStatus: 'synced' } });
    await messages.updateMany({ source: { $exists: false }, odooAttempts: { $gte: 10 } }, { $set: { source: 'legacy', enquiryStatus: 'sync_failed' } });
    await messages.updateMany({ source: { $exists: false } }, { $set: { source: 'legacy', enquiryStatus: 'pending_sync' } });
    return conn;
  } catch (err) {
    console.error('❌ MongoDB connection failed:', err.message);
    process.exit(1);
  }
};

export default connectDB;
