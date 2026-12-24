import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { isOdooEnabled } from '../../services/odoo.js';
import { modelFields, pick, firstField, m2o, hrCall as odoo, cached, odooDateTime, odooDate } from '../hr/hrOdoo.js';

// Developer portal API (pixoxiq.com/department/developer). Read only, live from Odoo Project (and
// Timesheets when installed). Nothing is copied into MongoDB and no sample data is ever returned.
// Field names differ between Odoo versions, so every read only asks for fields that exist.

const requireProject = async () => {
  if (!isOdooEnabled()) throw new ApiError(503, 'Odoo is not connected');
  const fields = await modelFields('project.task');
  if (!fields) throw ApiError.notFound('The Odoo Project app is not installed');
  return fields;
};

const page = (req, max = 100) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), max);
  const pageNo = Math.max(Number(req.query.page) || 1, 1);
  return { limit, pageNo, offset: (pageNo - 1) * limit };
};
const paginate = (pageNo, limit, total) => ({ page: pageNo, limit, total, pages: Math.max(Math.ceil(total / limit), 1) });
const searchTerm = (req) => String(req.query.search || '').trim().slice(0, 80);
const m2m = (v) => (Array.isArray(v) ? v : []);

// Open / closed tasks. Odoo 17+ has `state` (1_done, 1_canceled); 15-16 mark closing stages with is_closed;
// older ones only fold the closing stages.
const DONE_STATES = ['1_done', '1_canceled'];
const openDomain = (f) => (f.has('state') ? [['state', 'not in', DONE_STATES]] : f.has('is_closed') ? [['is_closed', '=', false]] : [['stage_id.fold', '=', false]]);
const doneDomain = (f) => (f.has('state') ? [['state', '=', '1_done']] : f.has('is_closed') ? [['is_closed', '=', true]] : [['stage_id.fold', '=', true]]);
const isClosed = (f, t) => (f.has('state') ? DONE_STATES.includes(t.state) : f.has('is_closed') ? Boolean(t.is_closed) : false);

// Assignees: user_ids (Odoo 15+) or user_id (older)
const assigneeField = (f) => firstField(f, ['user_ids', 'user_id']);
const hoursFields = (f) => ({
  planned: firstField(f, ['allocated_hours', 'planned_hours']),
  spent: firstField(f, ['effective_hours']),
});

const TASK_FIELDS = (f) => {
  const h = hoursFields(f);
  return pick(f, ['name', 'project_id', 'stage_id', 'priority', 'date_deadline', 'state', 'is_closed', 'kanban_state', 'tag_ids', 'parent_id', 'progress', 'remaining_hours', 'date_last_stage_update', 'create_date', assigneeField(f), h.planned, h.spent].filter(Boolean));
};

const today = () => odooDate(new Date());
const taskRow = (f, users = {}) => {
  const a = assigneeField(f);
  const h = hoursFields(f);
  return (t) => {
    const ids = a === 'user_ids' ? m2m(t.user_ids) : t.user_id ? [t.user_id[0]] : [];
    const closed = isClosed(f, t);
    const deadline = t.date_deadline ? String(t.date_deadline).slice(0, 10) : null;
    return {
      id: t.id,
      name: t.name,
      project: m2o(t.project_id),
      stage: m2o(t.stage_id),
      parent: m2o(t.parent_id),
      assignees: a === 'user_id' && t.user_id ? [m2o(t.user_id)] : ids.map((id) => ({ id, name: users[id] || `User ${id}` })),
      priority: t.priority === '1' || t.priority === '2' || t.priority === '3',
      deadline,
      state: t.state || null,
      blocked: t.kanban_state === 'blocked' || t.state === '04_waiting_normal',
      closed,
      overdue: !closed && deadline ? deadline < today() : false,
      plannedHours: h.planned ? t[h.planned] ?? null : null,
      spentHours: h.spent ? t[h.spent] ?? null : null,
      progress: t.progress ?? null,
      tagIds: m2m(t.tag_ids),
      stageSince: t.date_last_stage_update || null,
      created: t.create_date || null,
    };
  };
};

// Names for the assignee ids of user_ids (a many2many only sends ids)
const userNames = async (tasks, f) => {
  if (assigneeField(f) !== 'user_ids') return {};
  const ids = [...new Set(tasks.flatMap((t) => m2m(t.user_ids)))];
  if (!ids.length) return {};
  const users = await odoo('res.users', 'search_read', { domain: [['id', 'in', ids]], fields: ['name'] });
  return Object.fromEntries(users.map((u) => [u.id, u.name]));
};

// The Odoo user with the same email as the signed-in portal account ("My tasks"), or null
const myOdooUser = async (req) => {
  const email = String(req.admin?.email || '').toLowerCase();
  if (!email) return null;
  return cached(`development:user:${email}`, 10 * 60_000, async () => {
    const [u] = await odoo('res.users', 'search_read', { domain: ['|', ['login', '=ilike', email], ['email', '=ilike', email]], fields: ['name'], limit: 1 });
    return u ? { id: u.id, name: u.name } : null;
  });
};

const assignedTo = (f, userId) => {
  const a = assigneeField(f);
  return a ? [[a, 'in', [userId]]] : [];
};

// ---------- Dashboard ----------

export const getDashboard = asyncHandler(async (req, res) => {
  const f = await requireProject();
  const me = await myOdooUser(req);
  // Shared numbers are cached for everyone; "my tasks" is per user
  const shared = await cached('development:dashboard', 60_000, async () => {
    const now = new Date();
    const since = new Date(now.getTime() - 13 * 86400000);
    since.setUTCHours(0, 0, 0, 0);

    const open = await odoo('project.task', 'search_read', { domain: openDomain(f), fields: TASK_FIELDS(f), order: 'date_deadline asc, id asc' });
    const users = await userNames(open, f);
    const rows = open.map(taskRow(f, users));

    // Finished tasks per day (last 14 days): the stage change date is the closest "done on" date
    const doneField = firstField(f, ['date_last_stage_update', 'write_date']);
    const done = await odoo('project.task', 'search_read', { domain: [...doneDomain(f), [doneField, '>=', odooDateTime(since)]], fields: [doneField] });
    const days = [];
    for (let i = 0; i < 14; i += 1) {
      const d = new Date(since.getTime() + i * 86400000);
      days.push({ date: d.toISOString().slice(0, 10), done: 0, hours: 0 });
    }
    const dayIndex = Object.fromEntries(days.map((d, i) => [d.date, i]));
    for (const t of done) {
      const i = dayIndex[String(t[doneField] || '').slice(0, 10)];
      if (i !== undefined) days[i].done += 1;
    }

    // Timesheet hours per day (only with the Timesheets app)
    const lineFields = await modelFields('account.analytic.line');
    const timesheets = Boolean(lineFields?.has('project_id'));
    if (timesheets) {
      const lines = await odoo('account.analytic.line', 'search_read', {
        domain: [['project_id', '!=', false], ['date', '>=', odooDate(since)]],
        fields: ['date', 'unit_amount'],
      });
      for (const l of lines) {
        const i = dayIndex[String(l.date).slice(0, 10)];
        if (i !== undefined) days[i].hours += l.unit_amount || 0;
      }
    }

    // Open tasks per project
    const byProject = {};
    for (const t of rows) {
      if (!t.project) continue;
      const p = (byProject[t.project.id] ||= { id: t.project.id, name: t.project.name, open: 0, overdue: 0 });
      p.open += 1;
      if (t.overdue) p.overdue += 1;
    }
    const projectFields = await modelFields('project.project');
    const projects = await odoo('project.project', 'search_count', { domain: projectFields?.has('active') ? [['active', '=', true]] : [] });

    return {
      counts: {
        projects,
        openTasks: rows.length,
        overdue: rows.filter((t) => t.overdue).length,
        dueThisWeek: rows.filter((t) => !t.overdue && t.deadline && t.deadline <= odooDate(new Date(now.getTime() + 7 * 86400000))).length,
        unassigned: rows.filter((t) => !t.assignees.length).length,
        blocked: rows.filter((t) => t.blocked).length,
        doneLast14: days.reduce((s, d) => s + d.done, 0),
        hoursLast14: timesheets ? days.reduce((s, d) => s + d.hours, 0) : null,
      },
      timesheets,
      activity: days,
      projects: Object.values(byProject).sort((a, b) => b.open - a.open).slice(0, 8),
      overdue: rows.filter((t) => t.overdue).slice(0, 8),
      openRows: rows,
    };
  });

  const mine = me ? shared.openRows.filter((t) => t.assignees.some((a) => a.id === me.id)) : [];
  const { openRows, ...data } = shared;
  res.json({
    success: true,
    data: {
      ...data,
      me: me ? { name: me.name, open: mine.length, overdue: mine.filter((t) => t.overdue).length, tasks: mine.slice(0, 8) } : null,
    },
  });
});

// ---------- Projects ----------

const PROJECT_FIELDS = ['name', 'user_id', 'partner_id', 'date_start', 'date', 'task_count', 'open_task_count', 'closed_task_count', 'last_update_status', 'tag_ids', 'allow_timesheets'];

const projectRow = (p) => ({
  id: p.id,
  name: p.name,
  manager: m2o(p.user_id),
  customer: m2o(p.partner_id),
  start: p.date_start || null,
  end: p.date || null,
  tasks: p.task_count ?? null,
  openTasks: p.open_task_count ?? null,
  closedTasks: p.closed_task_count ?? null,
  status: p.last_update_status && p.last_update_status !== 'to_define' ? p.last_update_status : null,
});

export const listProjects = asyncHandler(async (req, res) => {
  await requireProject();
  const pf = await modelFields('project.project');
  const domain = pf.has('active') ? [['active', '=', true]] : [];
  const term = searchTerm(req);
  if (term) domain.push('|', ['name', 'ilike', term], ['partner_id.name', 'ilike', term]);
  const rows = await odoo('project.project', 'search_read', { domain, fields: pick(pf, PROJECT_FIELDS), order: 'name asc' });
  res.json({ success: true, data: rows.map(projectRow) });
});

export const getProject = asyncHandler(async (req, res) => {
  const f = await requireProject();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Project not found');
  const pf = await modelFields('project.project');
  const [p] = await odoo('project.project', 'search_read', { domain: [['id', '=', id]], fields: pick(pf, [...PROJECT_FIELDS, 'description']), limit: 1 });
  if (!p) throw ApiError.notFound('Project not found');

  // Open tasks grouped by stage, in the project's stage order
  const tasks = await odoo('project.task', 'search_read', { domain: [['project_id', '=', id], ...openDomain(f)], fields: TASK_FIELDS(f), order: 'priority desc, date_deadline asc, id asc' });
  const users = await userNames(tasks, f);
  const rows = tasks.map(taskRow(f, users));
  const stages = await odoo('project.task.type', 'search_read', { domain: [['project_ids', 'in', [id]]], fields: ['name', 'sequence', 'fold'], order: 'sequence asc, id asc' });
  const columns = stages.filter((s) => !s.fold || rows.some((t) => t.stage?.id === s.id)).map((s) => ({ id: s.id, name: s.name, tasks: rows.filter((t) => t.stage?.id === s.id) }));
  const noStage = rows.filter((t) => !t.stage || !stages.some((s) => s.id === t.stage.id));
  if (noStage.length) columns.unshift({ id: 0, name: 'No stage', tasks: noStage });

  res.json({
    success: true,
    data: {
      ...projectRow(p),
      description: typeof p.description === 'string' ? p.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '',
      columns,
    },
  });
});

// ---------- Tasks ----------

export const listTasks = asyncHandler(async (req, res) => {
  const f = await requireProject();
  const { limit, pageNo, offset } = page(req);
  const domain = [];
  switch (req.query.status) {
    case 'overdue': domain.push(...openDomain(f), ['date_deadline', '<', today()]); break;
    case 'done': domain.push(...doneDomain(f)); break;
    case 'all': break;
    default: domain.push(...openDomain(f));
  }
  if (req.query.project) domain.push(['project_id', '=', Number(req.query.project)]);
  if (req.query.mine === '1') {
    const me = await myOdooUser(req);
    if (!me) return res.json({ success: true, data: [], pagination: paginate(pageNo, limit, 0), noOdooUser: true });
    domain.push(...assignedTo(f, me.id));
  }
  if (req.query.unassigned === '1' && assigneeField(f)) domain.push([assigneeField(f), '=', false]);
  const term = searchTerm(req);
  if (term) domain.push('|', ['name', 'ilike', term], ['project_id.name', 'ilike', term]);
  const doneSort = firstField(f, ['date_last_stage_update', 'write_date']);
  const order = req.query.status === 'done' ? `${doneSort} desc` : 'priority desc, date_deadline asc, id desc';

  const total = await odoo('project.task', 'search_count', { domain });
  const tasks = await odoo('project.task', 'search_read', { domain, fields: TASK_FIELDS(f), order, limit, offset });
  const users = await userNames(tasks, f);
  res.json({ success: true, data: tasks.map(taskRow(f, users)), pagination: paginate(pageNo, limit, total) });
});

export const getTask = asyncHandler(async (req, res) => {
  const f = await requireProject();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Task not found');
  const [t] = await odoo('project.task', 'search_read', { domain: [['id', '=', id]], fields: [...TASK_FIELDS(f), ...pick(f, ['description', 'child_ids', 'timesheet_ids'])], limit: 1 });
  if (!t) throw ApiError.notFound('Task not found');
  const users = await userNames([t], f);

  const tags = t.tag_ids?.length ? await odoo('project.tags', 'search_read', { domain: [['id', 'in', t.tag_ids]], fields: ['name'] }) : [];
  const subtasks = t.child_ids?.length
    ? (await odoo('project.task', 'search_read', { domain: [['id', 'in', t.child_ids]], fields: TASK_FIELDS(f) })).map(taskRow(f, users))
    : [];
  const lineFields = await modelFields('account.analytic.line');
  const timesheets = t.timesheet_ids?.length && lineFields
    ? await odoo('account.analytic.line', 'search_read', {
        domain: [['id', 'in', t.timesheet_ids]],
        fields: pick(lineFields, ['date', 'name', 'unit_amount', 'employee_id', 'user_id']),
        order: 'date desc',
        limit: 50,
      })
    : [];

  res.json({
    success: true,
    data: {
      ...taskRow(f, users)(t),
      tags: tags.map((g) => g.name),
      description: typeof t.description === 'string' ? t.description.replace(/<(br|\/p|\/li)[^>]*>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{3,}/g, '\n\n').trim() : '',
      subtasks,
      timesheets: timesheets.map((l) => ({ id: l.id, date: l.date, description: l.name || '', hours: l.unit_amount || 0, who: m2o(l.employee_id) || m2o(l.user_id) })),
    },
  });
});
