/**
 * Permission catalogue (spec IAM-002): `resource:action`. Later milestones add
 * their own entries here; a role can only be granted permissions listed here.
 */
export const PERMISSIONS = [
  'tenant:read', 'tenant:manage', 'subscription:manage',
  'branch:read', 'branch:manage',
  'user:read', 'user:manage', 'role:manage', 'device:manage',
  'audit:read',
  'patient:read', 'patient:create', 'patient:update', 'patient:merge',
  'catalog:read', 'catalog:manage',
  'order:read', 'order:create', 'order:update', 'order:cancel',
  'specimen:read', 'specimen:collect', 'specimen:receive', 'specimen:reject', 'specimen:print',
  'result:read', 'result:enter', 'result:verify', 'result:authorize', 'result:amend', 'result:critical_ack',
  'report:read', 'report:issue',
  'billing:read', 'billing:collect', 'billing:refund', 'billing:approve_discount', 'billing:adjust_shift',
  'inventory:read', 'inventory:manage',
  'appointment:read', 'appointment:manage',
  'sync:read', 'sync:resolve',
  'notification:read', 'notification:manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];
export const isPermission = (p: string): p is Permission => (PERMISSIONS as readonly string[]).includes(p);

const all: Permission[] = [...PERMISSIONS];
const except = (...drop: Permission[]) => all.filter((p) => !drop.includes(p));

export const OWNER_ROLE = 'Laboratory Owner';

/**
 * The tenant-level SRS roles (section 2) as editable templates created for every
 * new tenant (IAM-003). SaaS Super Admin is a platform role, not a tenant role.
 */
export const ROLE_TEMPLATES: { name: string; description: string; permissions: Permission[] }[] = [
  { name: OWNER_ROLE, description: 'Business configuration, branches, financial overview', permissions: all },
  {
    name: 'Laboratory Administrator',
    description: 'Staff, settings, tests, pricing, operations',
    permissions: except('subscription:manage'),
  },
  {
    name: 'Branch Manager',
    description: 'Branch-specific operations and reporting',
    permissions: [
      'tenant:read', 'branch:read', 'user:read', 'audit:read', 'patient:read', 'catalog:read', 'order:read',
      'specimen:read', 'result:read', 'report:read', 'billing:read', 'billing:approve_discount', 'inventory:read',
      'appointment:read', 'sync:read', 'notification:read',
    ],
  },
  {
    name: 'Receptionist',
    description: 'Patient registration, orders, billing',
    permissions: [
      'branch:read', 'patient:read', 'patient:create', 'patient:update', 'catalog:read', 'order:read',
      'order:create', 'order:update', 'specimen:read', 'specimen:print', 'report:read', 'billing:read',
      'billing:collect', 'appointment:read', 'appointment:manage',
    ],
  },
  {
    name: 'Phlebotomist',
    description: 'Sample collection, labeling, tracking',
    // billing:collect: home-collection visits take payment at the door (APT-003).
    permissions: ['patient:read', 'order:read', 'specimen:read', 'specimen:collect', 'specimen:print', 'appointment:read', 'billing:collect'],
  },
  {
    name: 'Laboratory Technician',
    description: 'Sample processing, result entry, QC',
    permissions: [
      'patient:read', 'catalog:read', 'order:read', 'specimen:read', 'specimen:receive', 'specimen:reject',
      'result:read', 'result:enter', 'result:verify', 'result:critical_ack', 'inventory:read',
    ],
  },
  {
    name: 'Pathologist',
    description: 'Result review, authorization, critical findings',
    permissions: [
      'patient:read', 'catalog:read', 'order:read', 'specimen:read', 'result:read', 'result:verify',
      'result:authorize', 'result:amend', 'result:critical_ack', 'report:read', 'report:issue',
    ],
  },
  {
    name: 'Cashier / Accountant',
    description: 'Payments, refunds, expenses, receivables',
    permissions: ['patient:read', 'order:read', 'billing:read', 'billing:collect', 'billing:refund', 'billing:adjust_shift'],
  },
  {
    name: 'Inventory Manager',
    description: 'Reagents, stock, purchases, suppliers',
    permissions: ['branch:read', 'inventory:read', 'inventory:manage'],
  },
  { name: 'Referring Doctor', description: 'Referrals and authorized report access', permissions: ['report:read'] },
  { name: 'Patient', description: 'Report downloads, appointments, invoices', permissions: ['report:read', 'appointment:read'] },
  {
    name: 'Collection Center Agent',
    description: 'Orders, samples, payments, dispatch',
    permissions: [
      'patient:read', 'patient:create', 'catalog:read', 'order:read', 'order:create', 'specimen:read',
      'specimen:collect', 'specimen:print', 'billing:collect',
    ],
  },
  {
    name: 'Auditor / Quality Manager',
    description: 'Compliance, audit logs, quality monitoring',
    permissions: [
      'tenant:read', 'branch:read', 'user:read', 'audit:read', 'order:read', 'result:read', 'report:read',
      'billing:read', 'sync:read',
    ],
  },
];
