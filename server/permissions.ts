export type WorkspaceRole = 'owner' | 'manager' | 'editor' | 'portfolio-editor';

export const rolePermissions: Record<WorkspaceRole, readonly string[]> = {
  owner: ['*'],
  manager: [
    'studio.read',
    'members.read',
    'assignments.read',
    'assignments.write',
    'clients.read',
    'clients.write',
    'enquiries.read',
    'enquiries.write',
    'estimates.read',
    'estimates.write',
    'bookings.read',
    'bookings.write',
    'calendar.read',
    'calendar.write',
    'delivery.read',
    'delivery.write',
    'finance.read',
    'finance.write',
    'documents.read',
  ],
  editor: ['studio.read', 'delivery.read', 'delivery.write'],
  'portfolio-editor': ['portfolio.read', 'portfolio.write'],
};

export function hasPermission(role: WorkspaceRole, permission: string) {
  if (!normalizeRole(role)) return false;
  return (
    rolePermissions[role].includes('*') ||
    rolePermissions[role].includes(permission)
  );
}

export function normalizeRole(value: unknown): WorkspaceRole | undefined {
  return value === 'owner' ||
    value === 'manager' ||
    value === 'editor' ||
    value === 'portfolio-editor'
    ? value
    : undefined;
}

// Public role names map to the established database and session roles.
export function canInvite(
  actor: WorkspaceRole,
  role: WorkspaceRole,
  delegate = false,
) {
  if (role === 'owner') return false;
  return (
    actor === 'owner' ||
    (actor === 'manager' &&
      (role === 'editor' || (role === 'manager' && delegate)))
  );
}
