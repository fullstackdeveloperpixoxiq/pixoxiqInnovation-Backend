import { Router } from 'express';
import {
  listMessages,
  getMessage,
  updateMessage,
  deleteMessage,
  bulkMessages,
  getMessageAttachment,
  retryMessageSync,
} from '../controllers/messageController.js';

const router = Router();

router.get('/', listMessages);
router.post('/bulk', bulkMessages);
router.get('/:id/attachments/:index', getMessageAttachment);
// Manual Odoo CRM sync retry (idempotent: never creates a second lead)
router.post('/:id/odoo-retry', retryMessageSync);
router.route('/:id').get(getMessage).patch(updateMessage).delete(deleteMessage);

export default router;
