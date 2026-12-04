import Service from '../models/Service.js';

// Built-in section images of the website's hand-built service pages
// (pixoxiq-innovations-online/src/data/services.ts). Copied into the database once, so admins
// can see, replace and remove them.
export const DEFAULT_SERVICE_IMAGES = {
  'oem-manufacturing': ['/Images/OEM/OEM1.jpg', '/Images/OEM/OEM2.jpg'],
  'odm-solutions': ['/Images/ODM/ODM1.jpg', '/Images/ODM/ODM2.jpg'],
  'iot-development': ['/Images/LOT/LOT1.jpg', '/Images/LOT/LOT2.jpg'],
  'industrial-design': ['/Images/Industrial/Industrial1.jpg', '/Images/Industrial/Industrial2.jpg'],
  'embedded-engineering': ['/Images/Embedded/EMP1.jpg', '/Images/Embedded/EMP2.jpg'],
  'software-development': ['/Images/SoftWareDev/SoftWareDev1.jpg', '/Images/SoftWareDev/SoftWareDev2.jpg'],
  'rapid-prototyping': ['/Images/Rapid/Rapid1.jpg', '/Images/Rapid/Rapid2.jpg'],
  'compliance-testing': ['/Images/Compliance/Compliance1.jpg', '/Images/Compliance/Compliance2.jpg'],
  'quality-assurance': ['/Images/Quality/Quality1.jpg', '/Images/Quality/Quality2.jpg'],
  'branding-packaging': ['/Images/BrandAndPack/BrandAndPack1.jpg', '/Images/BrandAndPack/BrandAndPack2.jpg'],
  'dfm-optimization': ['/Images/DFM/DFM1.jpg', '/Images/DFM/DFM2.jpg'],
  'global-export': ['/Images/Global/Global1.jpg', '/Images/Global/Global2.jpg'],
};

// Fills `images` for built-in services that never had it set. Services an admin already edited are left alone.
export const backfillServiceImages = async () => {
  const ops = Object.entries(DEFAULT_SERVICE_IMAGES).map(([slug, images]) => ({
    updateOne: { filter: { slug, images: { $exists: false } }, update: { $set: { images } } },
  }));
  const result = await Service.bulkWrite(ops);
  if (result.modifiedCount) console.log(`[services] added default images to ${result.modifiedCount} service(s)`);
};
