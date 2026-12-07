import { Router } from 'express';
import {
  listMessages,
  getMessage,
  updateMessage,
  deleteMessage,
  bulkMessages,
  getMessageAttachment,
  retryMessageSync,
  reviewMessage,
} from '../controllers/messageController.js';

const router = Router();

router.get('/', listMessages);
router.post('/bulk', bulkMessages);
router.get('/:id/attachments/:index', getMessageAttachment);
// Manual Odoo CRM sync retry (idempotent: never creates a second lead)
router.post('/:id/odoo-retry', retryMessageSync);
// Review decision; approving for a consultation issues the customer's booking link
router.patch('/:id/review', reviewMessage);
router.route('/:id').get(getMessage).patch(updateMessage).delete(deleteMessage);

export default router;
