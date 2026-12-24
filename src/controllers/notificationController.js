import Admin from '../models/Admin.js';
import Application from '../models/Application.js';
import Appointment from '../models/Appointment.js';
import ChatEnquiry from '../models/ChatEnquiry.js';
import Message from '../models/Message.js';
import ProductionAlert from '../models/ProductionAlert.js';
import SalesEnquiry from '../models/SalesEnquiry.js';
import Subscriber from '../models/Subscriber.js';
import Testimonial from '../models/Testimonial.js';
import User from '../models/User.js';
import { usesPermissions } from '../middleware/auth.js';
import asyncHandler from '../utils/asyncHandler.js';

const WINDOW_DAYS = 30; // older activity is never shown or counted
const MAX_ITEMS = 30;

// Activity shown in the admin panel's bell. `section` is the access key (config/sections.js) an
// account needs to see it; `date` is the field that says when it happened.
const SOURCES = [
  {
    type: 'message', section: 'messages', Model: Message, date: 'createdAt', fields: 'name interest',
    text: (d) => ({ title: 'New contact message', detail: [d.name, d.interest].filter(Boolean).join(' · ') }),
  },
  {
    type: 'application', section: 'applications', Model: Application, date: 'createdAt', fields: 'name position',
    text: (d) => ({ title: 'New job application', detail: `${d.name} · ${d.position}` }),
  },
  {
    // Only reviews clients sent through the review link, not ones an admin typed in
    type: 'review', section: 'testimonials', Model: Testimonial, date: 'createdAt', fields: 'name company rating', filter: { source: 'client' },
    text: (d) => ({ title: `New ${d.rating}-star review`, detail: [d.name, d.company].filter(Boolean).join(' · ') }),
  },
  {
    type: 'registration', section: 'users', Model: User, date: 'createdAt', fields: 'name company',
    text: (d) => ({ title: 'New user registration', detail: [d.name, d.company].filter(Boolean).join(' · ') }),
  },
  {
    type: 'consultation', section: 'consultations', Model: Appointment, date: 'createdAt', fields: 'customer.name customer.company', filter: { status: { $ne: 'failed' } },
    text: (d) => ({ title: 'New consultation booking', detail: [d.customer?.name, d.customer?.company].filter(Boolean).join(' · ') }),
  },
  {
    // Skip the enquiries this account recorded itself
    type: 'salesEnquiry', section: 'salesEnquiries', Model: SalesEnquiry, date: 'createdAt', fields: 'clientName company', filter: (admin) => ({ createdBy: { $ne: admin._id } }),
    text: (d) => ({ title: 'New sales enquiry', detail: [d.clientName, d.company].filter(Boolean).join(' · ') }),
  },
  {
    type: 'jobQuery', section: 'jobQueries', Model: ChatEnquiry, date: 'createdAt', fields: 'name email vacancyTitle', filter: { type: 'job' },
    text: (d) => ({ title: 'New job query (AI assistant)', detail: [d.name || d.email, d.vacancyTitle].filter(Boolean).join(' · ') }),
  },
  {
    // Counted once the email address is verified
    type: 'subscriber', section: 'announcements', Model: Subscriber, date: 'subscribedAt', fields: 'email', filter: { status: 'subscribed' },
    text: (d) => ({ title: 'New newsletter subscriber', detail: d.email }),
  },
  {
    // Disappears once the employee reports, leaves or the shift ends
    type: 'missingReport', section: 'production', Model: ProductionAlert, date: 'createdAt', fields: 'employeeName workorderName', filter: { status: 'open' },
    text: (d) => ({ title: 'Missing production report', detail: [d.employeeName, d.workorderName].filter(Boolean).join(' · ') }),
  },
];

// Older accounts without ticked sections: same access as the role rules in middleware/auth.js
const ROLE_SECTIONS = { hr: ['jobQueries', 'consultations'], sales: [], production: ['production'] };

export const visibleSources = (admin) => {
  const keys = usesPermissions(admin) ? admin.permissions : ROLE_SECTIONS[admin.role];
  if (keys) return SOURCES.filter((s) => keys.includes(s.section));
  return ['superadmin', 'admin'].includes(admin.role) ? SOURCES : [];
};

export const listNotifications = asyncHandler(async (req, res) => {
  const now = new Date();
  const since = new Date(now.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const seenAt = req.admin.notificationsSeenAt;
  const unreadSince = seenAt && seenAt > since ? seenAt : since;

  const groups = await Promise.all(
    visibleSources(req.admin).map(async ({ type, Model, date, fields, filter, text }) => {
      const base = typeof filter === 'function' ? filter(req.admin) : filter || {};
      const [docs, unread] = await Promise.all([
        Model.find({ ...base, [date]: { $gt: since, $lte: now } }).select(`${fields} ${date}`).sort({ [date]: -1 }).limit(MAX_ITEMS).lean(),
        Model.countDocuments({ ...base, [date]: { $gt: unreadSince, $lte: now } }),
      ]);
      return {
        unread,
        items: docs.map((d) => ({ id: `${type}:${d._id}`, type, ...text(d), at: d[date], unread: d[date] > unreadSince })),
      };
    })
  );

  res.json({
    success: true,
    data: {
      items: groups.flatMap((g) => g.items).sort((a, b) => b.at - a.at).slice(0, MAX_ITEMS),
      unread: groups.reduce((sum, g) => sum + g.unread, 0),
      asOf: now, // sent back when marking as read, so anything arriving in between stays unread
    },
  });
});

export const markNotificationsSeen = asyncHandler(async (req, res) => {
  const asOf = new Date(req.body?.asOf);
  const now = new Date();
  const seenAt = Number.isNaN(asOf.getTime()) || asOf > now ? now : asOf;
  await Admin.updateOne({ _id: req.admin._id }, { $max: { notificationsSeenAt: seenAt } }, { timestamps: false });
  res.json({ success: true });
});
