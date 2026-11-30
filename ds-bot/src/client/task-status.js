export const ACTIVE_TASK_STATUSES = new Set(['running', 'waiting_work', 'waiting_approval'])

export const isActiveTask = task => task !== undefined && task !== null && ACTIVE_TASK_STATUSES.has(task.status)
