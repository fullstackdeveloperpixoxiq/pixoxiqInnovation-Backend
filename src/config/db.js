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
    return conn;
  } catch (err) {
    console.error('❌ MongoDB connection failed:', err.message);
    process.exit(1);
  }
};

export default connectDB;
