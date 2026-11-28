import { Channel } from './providers';

export type NotificationEvent = 'report_ready' | 'appointment_booked' | 'appointment_reminder' | 'critical_result';
export const EVENTS: NotificationEvent[] = ['report_ready', 'appointment_booked', 'appointment_reminder', 'critical_result'];
export const CHANNELS: Channel[] = ['sms', 'whatsapp', 'email'];
export const LANGUAGES = ['en', 'ur'];

/** Variables each event offers its templates (NTF-001). */
export const VARIABLES: Record<NotificationEvent, string[]> = {
  report_ready: ['lab_name', 'branch_name', 'patient_name', 'order_no', 'report_status', 'report_link'],
  appointment_booked: ['lab_name', 'branch_name', 'patient_name', 'appointment_time', 'visit_kind', 'preparation', 'portal_link'],
  appointment_reminder: ['lab_name', 'branch_name', 'patient_name', 'appointment_time', 'visit_kind', 'preparation'],
  critical_result: ['lab_name', 'branch_name', 'order_no', 'mrn', 'test_name', 'value', 'flag'],
};

interface Wording { subject?: string; body: string }

/** Built-in wording, used until a lab writes its own. Short enough for one or two SMS. */
const DEFAULTS: Record<string, Record<NotificationEvent, Wording>> = {
  en: {
    report_ready: {
      subject: 'Your report from {{lab_name}} is ready',
      body: '{{lab_name}}: the {{report_status}} report for {{patient_name}} (order {{order_no}}) is ready. Download: {{report_link}}',
    },
    appointment_booked: {
      subject: 'Appointment confirmed at {{lab_name}}',
      body: '{{lab_name}}: {{patient_name}}, your {{visit_kind}} is booked for {{appointment_time}}.{{preparation}}',
    },
    appointment_reminder: {
      subject: 'Reminder: appointment at {{lab_name}}',
      body: 'Reminder from {{lab_name}}: {{patient_name}}, your {{visit_kind}} is at {{appointment_time}}.{{preparation}}',
    },
    critical_result: {
      subject: 'CRITICAL result {{order_no}}',
      body: 'Critical result at {{branch_name}}: {{test_name}} {{value}} ({{flag}}), order {{order_no}}, MRN {{mrn}}. Call the requesting clinician and record the call in the LIMS.',
    },
  },
  ur: {
    report_ready: {
      subject: '{{lab_name}} کی رپورٹ تیار ہے',
      body: '{{lab_name}}: {{patient_name}} کی رپورٹ (آرڈر {{order_no}}) تیار ہے۔ ڈاؤن لوڈ: {{report_link}}',
    },
    appointment_booked: {
      subject: '{{lab_name}} میں اپائنٹمنٹ',
      body: '{{lab_name}}: {{patient_name}}، آپ کی اپائنٹمنٹ {{appointment_time}} پر طے ہے۔{{preparation}}',
    },
    appointment_reminder: {
      subject: '{{lab_name}} یاد دہانی',
      body: '{{lab_name}} کی یاد دہانی: {{patient_name}}، آپ کی اپائنٹمنٹ {{appointment_time}} پر ہے۔{{preparation}}',
    },
    critical_result: {
      subject: 'CRITICAL result {{order_no}}',
      body: 'Critical result at {{branch_name}}: {{test_name}} {{value}} ({{flag}}), order {{order_no}}, MRN {{mrn}}.',
    },
  },
};

export function defaultWording(event: NotificationEvent, language: string): Wording {
  return (DEFAULTS[language] ?? DEFAULTS.en)[event];
}

/** Replaces {{name}}. Unknown names become empty, so a template never leaks its markup. */
export function render(text: string, vars: Record<string, string | null | undefined>): string {
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k: string) => vars[k] ?? '').replace(/[ \t]+\n/g, '\n').trim();
}

/** Template text may only use the event's own variables (checked when it is saved). */
export function unknownVariables(event: NotificationEvent, ...texts: (string | null | undefined)[]): string[] {
  const allowed = new Set(VARIABLES[event]);
  const used = texts.flatMap((t) => [...(t ?? '').matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].map((m) => m[1]));
  return [...new Set(used.filter((v) => !allowed.has(v)))];
}
