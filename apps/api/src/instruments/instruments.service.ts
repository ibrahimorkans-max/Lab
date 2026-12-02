import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { CatalogService } from '../clinical/catalog.service';
import { ResultsService } from '../clinical/results.service';
import { isUuid, newId } from '../common/ids';
import { DbService, Tx } from '../db/db.service';
import { astmOrderReply, InstrumentResult, ParsedMessage, parseMessage, ParseError } from './parse';
import { AnalyzerProfile, presetFor } from './profiles';
import { labelZpl } from './zpl';
import { AgentCa, CsrError, signAgentCsr } from './agent-ca';
import type { Request } from 'express';
import type { TLSSocket } from 'node:tls';

export interface AuthedAgent {
  id: string;
  tenantId: string;
  branchId: string;
}

export interface Mapping {
  instrument_code: string;
  test_code: string;
  parameter_code: string;
  /** Multiply the analyzer's value by this to get the catalog unit (INS-005), e.g. 10 for g/L -> g/dL is 0.1. */
  factor?: number;
}

export interface IncomingMessage {
  message_id: string;
  analyzer_code: string;
  protocol: 'astm' | 'hl7';
  raw: string;
  received_at: string;
}

/** A message that cannot be imported as it is; a person decides (INS-006). */
class Quarantine extends Error {}

export const DUPLICATE_WINDOW_DAYS = 7;
const IMPORTABLE_STATUS = new Set(['', 'F', 'C', 'R']);

@Injectable()
export class InstrumentsService {
  constructor(
    private readonly db: DbService,
    private readonly results: ResultsService,
    private readonly catalog: CatalogService,
    private readonly audit: AuditService,
  ) {}

  private ca: AgentCa | null = null;

  // ------------------------------------------------------------------ agents

  /** Set by the agent gateway when the node starts its TLS listener for agents. */
  useCa(ca: AgentCa) {
    this.ca = ca;
  }

  /**
   * INS-001: an agent is whoever presents a client certificate, verified against
   * this node's CA, whose fingerprint belongs to an active agent. Requests over
   * plain HTTP, or with any other certificate, are refused.
   */
  async authenticate(req: Request): Promise<AuthedAgent> {
    const socket = req.socket as TLSSocket;
    if (!socket.encrypted || !socket.authorized) throw agentUnauthorized();
    const fp = socket.getPeerCertificate()?.fingerprint256;
    if (!fp) throw agentUnauthorized();
    const hit = (await this.db.pool.query('select * from app_agent_by_fingerprint($1)', [fp])).rows[0];
    if (!hit) throw agentUnauthorized();
    const row = await this.db.tx(hit.tenant_id, async (tx) => (await tx.query(
      `update agent set last_seen_at = now() where id = $1 and status = 'active' and cert_fingerprint = $2 and cert_not_after > now() returning branch_id`, [hit.id, fp],
    )).rows[0]);
    if (!row) throw agentUnauthorized();
    return { id: hit.id, tenantId: hit.tenant_id, branchId: row.branch_id };
  }

  /** A new agent and its one-time enrolment code (valid 24 hours), which also pins this node's CA. */
  createAgent(tenantId: string, userId: string, branchId: string, name: string) {
    const ca = this.requireCa();
    const id = newId();
    const secret = randomBytes(24).toString('base64url');
    return this.db.tx(tenantId, async (tx) => {
      await tx.query(
        `insert into agent (id, tenant_id, branch_id, name, enrollment_hash, enrollment_expires_at, created_by) values ($1,$2,$3,$4,$5,now() + interval '24 hours',$6)`,
        [id, tenantId, branchId, name, sha256Buf(secret), userId],
      );
      await this.audit.record(tx, { tenantId, userId, branchId, action: 'agent.create', recordType: 'agent', recordId: id, after: { name } });
      return { id, name, enrollment_code: `${secret}.${ca.fingerprint}`, expires_in: 24 * 3600, ca_fingerprint: ca.fingerprint };
    });
  }

  /** A new code for an existing agent (a new PC, or a certificate about to expire); its current certificate stops working. */
  reenrollAgent(tenantId: string, userId: string, id: string) {
    const ca = this.requireCa();
    const secret = randomBytes(24).toString('base64url');
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `update agent set enrollment_hash = $2, enrollment_expires_at = now() + interval '24 hours', cert_fingerprint = null, cert_serial = null,
                cert_not_after = null, status = 'active' where id = $1 returning name, branch_id`,
        [id, sha256Buf(secret)],
      );
      if (!rows[0]) throw new NotFoundException();
      await this.audit.record(tx, { tenantId, userId, branchId: rows[0].branch_id, action: 'agent.reenroll', recordType: 'agent', recordId: id });
      return { id, name: rows[0].name, enrollment_code: `${secret}.${ca.fingerprint}`, expires_in: 24 * 3600, ca_fingerprint: ca.fingerprint };
    });
  }

  /**
   * Called by the agent over TLS, before it has a certificate. The code is used
   * once; the agent's key never leaves its computer (only the request is sent).
   */
  async enroll(req: Request, tenantId: string, code: string, csrPem: string, hostname?: string) {
    const ca = this.requireCa();
    if (!(req.socket as TLSSocket).encrypted) throw new BadRequestException({ code: 'tls_required', message: 'Enrol over the agent port (HTTPS)' });
    const m = /^([A-Za-z0-9_-]{32})\.([0-9a-f]{64})$/.exec(code ?? '');
    if (!m || m[2] !== ca.fingerprint) throw agentUnauthorized();
    return this.db.tx(tenantId, async (tx) => {
      const a = (await tx.query(
        `select id, branch_id from agent where enrollment_hash = $1 and enrollment_expires_at > now() and status = 'active' for update`, [sha256Buf(m[1])],
      )).rows[0];
      if (!a) throw agentUnauthorized();
      let signed;
      try {
        signed = signAgentCsr(ca, csrPem, a.id, tenantId);
      } catch (e) {
        if (e instanceof CsrError) throw new BadRequestException({ code: 'invalid_csr', message: e.message });
        throw e;
      }
      await tx.query(
        `update agent set enrollment_hash = null, enrollment_expires_at = null, cert_fingerprint = $2, cert_serial = $3, cert_not_after = $4, hostname = $5,
                last_seen_at = now() where id = $1`,
        [a.id, signed.fingerprint, signed.serial, signed.notAfter.toISOString(), hostname?.slice(0, 120) ?? null],
      );
      await this.audit.record(tx, { tenantId, userId: null, branchId: a.branch_id, action: 'agent.enroll', recordType: 'agent', recordId: a.id, after: { hostname, cert_serial: signed.serial } });
      return { agent_id: a.id, certificate_pem: signed.certPem, ca_pem: ca.certPem, not_after: signed.notAfter.toISOString() };
    });
  }

  listAgents(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => (await tx.query(
      `select id, name, status, last_seen_at, created_at, hostname, cert_not_after, (cert_fingerprint is not null) as enrolled,
              (enrollment_hash is not null and enrollment_expires_at > now()) as awaiting_enrollment
         from agent order by created_at`,
    )).rows);
  }

  private requireCa(): AgentCa {
    if (!this.ca) throw new ConflictException({ code: 'agent_port_disabled', message: 'The agent port is not running on this branch server (AGENT_TLS_PORT)' });
    return this.ca;
  }

  revokeAgent(tenantId: string, userId: string, id: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rowCount } = await tx.query(`update agent set status = 'revoked' where id = $1`, [id]);
      if (!rowCount) throw new NotFoundException();
      await this.audit.record(tx, { tenantId, userId, action: 'agent.revoke', recordType: 'agent', recordId: id });
    });
  }

  // ------------------------------------------------------------------ analyzers

  listAnalyzers(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select a.id, a.code, a.name, a.model, a.protocol, a.profile, a.mappings, a.bidirectional, a.status, a.last_message_at, a.version,
                count(m.*) filter (where m.stored_at > now() - interval '24 hours')::int as messages_24h,
                count(m.*) filter (where m.stored_at > now() - interval '24 hours' and m.status = 'imported')::int as imported_24h,
                count(m.*) filter (where m.status = 'quarantined')::int as quarantined,
                count(m.*) filter (where m.stored_at > now() - interval '24 hours' and m.status = 'duplicate')::int as duplicates_24h
           from analyzer a left join instrument_message m on m.analyzer_id = a.id
          group by a.id order by a.code`,
      );
      return rows;
    });
  }

  createAnalyzer(tenantId: string, userId: string, branchId: string, input: { code: string; name: string; model: string; mappings?: Mapping[] }) {
    const preset = presetFor(input.model);
    if (!preset) throw new BadRequestException({ code: 'unknown_model', message: `Unknown model ${input.model}` });
    return this.db.tx(tenantId, async (tx) => {
      await this.checkMappings(tx, input.mappings ?? []);
      const id = newId();
      const { rows } = await tx.query(
        `insert into analyzer (id, tenant_id, branch_id, code, name, model, protocol, profile, mappings, bidirectional)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, code, name, model, protocol, profile, mappings, bidirectional, status, version`,
        [id, tenantId, branchId, input.code, input.name, input.model, preset.profile.protocol, JSON.stringify(preset.profile),
          JSON.stringify(input.mappings ?? []), preset.bidirectional],
      );
      await this.audit.record(tx, { tenantId, userId, branchId, action: 'analyzer.create', recordType: 'analyzer', recordId: id, after: rows[0] });
      return rows[0];
    });
  }

  updateAnalyzer(tenantId: string, userId: string, id: string, version: number, changes: { name?: string; mappings?: Mapping[]; status?: 'active' | 'inactive'; profile?: AnalyzerProfile }) {
    return this.db.tx(tenantId, async (tx) => {
      const before = (await tx.query('select * from analyzer where id = $1 for update', [id])).rows[0];
      if (!before) throw new NotFoundException();
      if (before.version !== version) throw new ConflictException({ code: 'version_conflict', message: 'The analyzer was changed by someone else' });
      if (changes.mappings) await this.checkMappings(tx, changes.mappings);
      if (changes.profile && changes.profile.protocol !== before.protocol) throw new BadRequestException({ code: 'protocol_change', message: 'The profile protocol must stay the same' });
      const { rows } = await tx.query(
        `update analyzer set name = coalesce($2, name), mappings = coalesce($3::jsonb, mappings), status = coalesce($4, status),
                profile = coalesce($5::jsonb, profile), version = version + 1, updated_at = now()
          where id = $1 returning id, code, name, model, protocol, profile, mappings, bidirectional, status, version`,
        [id, changes.name ?? null, changes.mappings ? JSON.stringify(changes.mappings) : null, changes.status ?? null, changes.profile ? JSON.stringify(changes.profile) : null],
      );
      await this.audit.record(tx, { tenantId, userId, branchId: before.branch_id, action: 'analyzer.update', recordType: 'analyzer', recordId: id, before: { mappings: before.mappings, status: before.status }, after: rows[0] });
      return rows[0];
    });
  }

  /** Every mapping must point at a real, non-calculated parameter of the current catalog. */
  private async checkMappings(tx: Tx, mappings: Mapping[]) {
    const tenantId = (await tx.query('select id from tenant limit 1')).rows[0].id;
    const catalog = await this.catalog.current(tenantId, tx);
    const seen = new Set<string>();
    for (const m of mappings) {
      if (!m.instrument_code?.trim()) throw new BadRequestException({ code: 'invalid_mapping', message: 'Every mapping needs an instrument code' });
      if (seen.has(m.instrument_code)) throw new BadRequestException({ code: 'invalid_mapping', message: `Instrument code ${m.instrument_code} is mapped twice` });
      seen.add(m.instrument_code);
      const test = catalog.doc.tests.find((t) => t.code === m.test_code);
      const param = test?.parameters.find((p) => p.code === m.parameter_code);
      if (!param) throw new BadRequestException({ code: 'invalid_mapping', message: `${m.test_code}.${m.parameter_code} is not in the catalog` });
      if (param.type === 'calculated') throw new BadRequestException({ code: 'invalid_mapping', message: `${param.name} is calculated by the system; do not import it` });
      if (m.factor !== undefined && !(typeof m.factor === 'number' && m.factor > 0)) throw new BadRequestException({ code: 'invalid_mapping', message: 'factor must be a positive number' });
    }
  }

  // ------------------------------------------------------------------ messages

  /**
   * INS-003/004/006/007. The raw message is stored first, whatever happens next.
   * A resend from the agent (same message id) returns the first answer; the same
   * content from the analyzer again within 7 days is logged as a duplicate and
   * imports nothing (OFF-014). Results are imported as "entered", never
   * authorized; anything that does not match goes to quarantine as a whole.
   */
  receive(agent: AuthedAgent, m: IncomingMessage) {
    if (!isUuid(m.message_id)) throw new BadRequestException({ code: 'invalid_message_id', message: 'message_id must be a uuid' });
    if (typeof m.raw !== 'string' || !m.raw.length || m.raw.length > 1_000_000) throw new BadRequestException({ code: 'invalid_raw', message: 'raw must be 1 byte to 1 MB of text' });
    return this.db.tx(agent.tenantId, async (tx) => {
      const prior = (await tx.query('select status, detail, parsed from instrument_message where id = $1', [m.message_id])).rows[0];
      if (prior) return { status: prior.status, detail: prior.detail, reply: prior.parsed?.reply ?? undefined };

      const analyzer = (await tx.query(`select * from analyzer where code = $1 and branch_id = $2`, [m.analyzer_code, agent.branchId])).rows[0];
      const sha = createHash('sha256').update(m.raw.replace(/\r\n/g, '\r')).digest('hex');
      const receivedAt = Number.isFinite(Date.parse(m.received_at)) ? m.received_at : new Date().toISOString();
      const store = (status: string, detail: string | null) =>
        tx.query(
          `insert into instrument_message (id, tenant_id, branch_id, analyzer_id, analyzer_code, agent_id, protocol, raw, sha256, received_at, status, detail)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [m.message_id, agent.tenantId, agent.branchId, analyzer?.id ?? null, m.analyzer_code, agent.id, m.protocol, m.raw, sha, receivedAt, status, detail],
        );

      if (!analyzer || analyzer.status !== 'active') {
        const detail = !analyzer ? `No analyzer with code ${m.analyzer_code} on this branch` : `Analyzer ${m.analyzer_code} is inactive`;
        await store('quarantined', detail);
        return { status: 'quarantined', detail };
      }
      await tx.query('update analyzer set last_message_at = now() where id = $1', [analyzer.id]);

      const dup = await tx.query(
        `select id, accessions from instrument_message where analyzer_id = $1 and sha256 = $2 and status not in ('duplicate', 'discarded')
            and received_at > now() - make_interval(days => $3) limit 1`,
        [analyzer.id, sha, DUPLICATE_WINDOW_DAYS],
      );
      if (dup.rows[0]) {
        const detail = `Same content as message ${dup.rows[0].id}`;
        await store('duplicate', detail);
        // Show which tubes the repeat was about, without parsing or importing anything.
        await tx.query('update instrument_message set accessions = $2 where id = $1', [m.message_id, dup.rows[0].accessions]);
        return { status: 'duplicate', detail };
      }

      await store('received', null);
      return this.process(tx, agent.tenantId, analyzer, m.message_id, m.raw, null);
    });
  }

  /** INS-006: after fixing a mapping (or the order), import a quarantined message again. */
  reprocess(tenantId: string, userId: string, messageId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const msg = (await tx.query('select * from instrument_message where id = $1 for update', [messageId])).rows[0];
      if (!msg) throw new NotFoundException();
      if (msg.status !== 'quarantined') throw new ConflictException({ code: 'not_quarantined', message: 'Only quarantined messages can be processed again' });
      const analyzer = (await tx.query(`select * from analyzer where code = $1 and branch_id = $2`, [msg.analyzer_code, msg.branch_id])).rows[0];
      if (!analyzer) throw new ConflictException({ code: 'unknown_analyzer', message: `Set up analyzer ${msg.analyzer_code} first` });
      await tx.query('update instrument_message set analyzer_id = $2 where id = $1', [messageId, analyzer.id]);
      const out = await this.process(tx, tenantId, analyzer, messageId, msg.raw, userId);
      await this.audit.record(tx, { tenantId, userId, branchId: msg.branch_id, action: 'instrument.reprocess', recordType: 'instrument_message', recordId: messageId, after: out });
      return out;
    });
  }

  discard(tenantId: string, userId: string, messageId: string, reason: string) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `update instrument_message set status = 'discarded', detail = coalesce(detail, '') || ' | discarded: ' || $2, handled_by = $3, handled_at = now()
          where id = $1 and status = 'quarantined' returning branch_id`,
        [messageId, reason, userId],
      );
      if (!rows[0]) throw new ConflictException({ code: 'not_quarantined', message: 'Only quarantined messages can be discarded' });
      await this.audit.record(tx, { tenantId, userId, branchId: rows[0].branch_id, action: 'instrument.discard', recordType: 'instrument_message', recordId: messageId, reason });
    });
  }

  listMessages(tenantId: string, status?: string, limit = 100) {
    return this.db.tx(tenantId, async (tx) => {
      const { rows } = await tx.query(
        `select id, analyzer_code, protocol, status, detail, accessions, result_count, received_at, stored_at, handled_at, raw
           from instrument_message where ($1::text is null or status = $1) order by stored_at desc limit $2`,
        [status ?? null, Math.min(limit, 500)],
      );
      return rows;
    });
  }

  private async process(tx: Tx, tenantId: string, analyzer: Record<string, any>, messageId: string, raw: string, userId: string | null) {
    let parsed: ParsedMessage;
    try {
      parsed = parseMessage(raw, analyzer.profile as AnalyzerProfile);
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      await this.finish(tx, messageId, 'quarantined', `Unreadable message: ${e.message}`, null, 0, userId);
      return { status: 'quarantined', detail: `Unreadable message: ${e.message}` };
    }
    // Recorded outside the import savepoint, so a quarantined message still shows which tubes it was about.
    const accessions = [...new Set([...parsed.results.map((r) => r.accession), ...parsed.queries])];
    await tx.query('update instrument_message set accessions = $2 where id = $1', [messageId, accessions]);

    await tx.query('savepoint import');
    try {

      if (parsed.queries.length && !parsed.results.length) {
        const reply = await this.answerQuery(tx, analyzer, parsed.queries);
        await this.finish(tx, messageId, 'answered', `Sent ${reply.filter((r) => r.startsWith('O')).length} order(s)`, { ...parsed, reply }, 0, userId);
        return { status: 'answered', reply };
      }
      const count = await this.importResults(tx, tenantId, analyzer, messageId, parsed.results);
      const status = count ? 'imported' : 'ignored';
      await this.finish(tx, messageId, status, count ? null : 'No final results in the message', parsed, count, userId);
      return { status, imported: count };
    } catch (e) {
      if (!(e instanceof Quarantine || e instanceof ConflictException || e instanceof BadRequestException)) throw e;
      await tx.query('rollback to savepoint import');
      const detail = e.message;
      await this.finish(tx, messageId, 'quarantined', detail, parsed, 0, userId);
      return { status: 'quarantined', detail };
    }
  }

  private finish(tx: Tx, id: string, status: string, detail: string | null, parsed: unknown, count: number, userId: string | null) {
    return tx.query(
      `update instrument_message set status = $2, detail = $3, parsed = $4, result_count = $5,
              handled_by = coalesce($6, handled_by), handled_at = case when $6::uuid is null then handled_at else now() end
        where id = $1`,
      [id, status, detail, parsed ? JSON.stringify(parsed) : null, count, userId],
    );
  }

  /** Matches barcode -> specimen in the lab -> ordered test -> mapped parameter, then enters the values. */
  private async importResults(tx: Tx, tenantId: string, analyzer: Record<string, any>, messageId: string, results: InstrumentResult[]): Promise<number> {
    const mappings = analyzer.mappings as Mapping[];
    const final = results.filter((r) => IMPORTABLE_STATUS.has((r.status ?? '').toUpperCase()));
    const byItem = new Map<string, Record<string, string | number>>();
    for (const r of final) {
      const s = (await tx.query(
        `select s.id, s.status, s.order_id from specimen s where s.accession_no = $1`,
        [r.accession.trim().toUpperCase()],
      )).rows[0];
      if (!s) throw new Quarantine(`No specimen with barcode ${r.accession}`);
      if (!['received', 'in_process'].includes(s.status)) throw new Quarantine(`Specimen ${r.accession} is ${s.status.replace(/_/g, ' ')}, not in the lab`);
      const map = mappings.find((m) => m.instrument_code === r.code);
      if (!map) throw new Quarantine(`Instrument code ${r.code} is not mapped to a test`);
      const item = (await tx.query(
        `select i.id from order_item i join specimen_item si on si.order_item_id = i.id
          where si.specimen_id = $1 and i.test_code = $2 and not i.cancelled`,
        [s.id, map.test_code],
      )).rows[0];
      if (!item) throw new Quarantine(`${map.test_code} was not ordered on specimen ${r.accession}`);
      const values = byItem.get(item.id) ?? {};
      const num = /^[+-]?\d+(\.\d+)?$/.test(r.value) ? Number(r.value) : null;
      values[map.parameter_code] = num !== null ? Number((num * (map.factor ?? 1)).toPrecision(12)) : r.value;
      byItem.set(item.id, values);
    }
    for (const [itemId, values] of byItem) {
      // Same checks as manual entry: impossible values, locked results… any refusal quarantines the whole message.
      await this.results.enterTx(tx, tenantId, null, itemId, values, {}, { analyzer: true, messageId });
    }
    return [...byItem.values()].reduce((n, v) => n + Object.keys(v).length, 0);
  }

  /** INS-008: what is ordered for each barcode, in the analyzer's own test codes. */
  private async answerQuery(tx: Tx, analyzer: Record<string, any>, accessions: string[]): Promise<string[]> {
    const mappings = analyzer.mappings as Mapping[];
    const orders: { accession: string; codes: string[] }[] = [];
    for (const acc of accessions) {
      const { rows } = await tx.query(
        `select i.test_code from specimen s join specimen_item si on si.specimen_id = s.id join order_item i on i.id = si.order_item_id
          where s.accession_no = $1 and s.status in ('collected', 'received', 'in_process') and not i.cancelled
            and not exists (select 1 from result r where r.order_item_id = i.id and r.status in ('verified', 'authorized'))`,
        [acc.toUpperCase()],
      );
      const tests = new Set(rows.map((r) => r.test_code));
      const codes = mappings.filter((m) => tests.has(m.test_code)).map((m) => m.instrument_code);
      if (codes.length) orders.push({ accession: acc, codes });
    }
    return astmOrderReply(orders);
  }

  // ------------------------------------------------------------------ printing (SPC-002/003)

  /** The agent reports its printers and takes queued jobs for them; jobs claimed but never finished are offered again. */
  claimJobs(agent: AuthedAgent, printers: { id: string; name: string; kind: 'label' | 'receipt' }[]) {
    return this.db.tx(agent.tenantId, async (tx) => {
      for (const p of printers ?? []) {
        if (!p?.id || !p.name || !['label', 'receipt'].includes(p.kind)) continue;
        await tx.query(
          `insert into printer (id, tenant_id, branch_id, agent_id, agent_printer_id, name, kind) values ($1,$2,$3,$4,$5,$6,$7)
           on conflict (agent_id, agent_printer_id) do update set name = excluded.name, kind = excluded.kind, last_seen_at = now()`,
          [newId(), agent.tenantId, agent.branchId, agent.id, p.id, p.name, p.kind],
        );
      }
      const { rows } = await tx.query(
        `update print_job j set status = 'claimed', claimed_at = now()
          from printer p
         where j.printer_id = p.id and p.agent_id = $1
           and (j.status = 'queued' or (j.status = 'claimed' and j.claimed_at < now() - interval '2 minutes'))
           and j.id in (select j2.id from print_job j2 join printer p2 on p2.id = j2.printer_id
                         where p2.agent_id = $1 and (j2.status = 'queued' or (j2.status = 'claimed' and j2.claimed_at < now() - interval '2 minutes'))
                         order by j2.created_at limit 20 for update skip locked)
        returning j.id, p.agent_printer_id as printer_id, j.data, j.encoding`,
        [agent.id],
      );
      return { jobs: rows };
    });
  }

  finishJob(agent: AuthedAgent, jobId: string, error: string | null) {
    return this.db.tx(agent.tenantId, async (tx) => {
      const { rowCount } = await tx.query(
        `update print_job j set status = $3, error = $4, done_at = now() from printer p
          where j.id = $1 and j.printer_id = p.id and p.agent_id = $2`,
        [jobId, agent.id, error ? 'failed' : 'done', error],
      );
      if (!rowCount) throw new NotFoundException();
    });
  }

  listPrinters(tenantId: string) {
    return this.db.tx(tenantId, async (tx) => (await tx.query(
      `select p.id, p.name, p.kind, p.last_seen_at, a.name as agent_name,
              (select count(*)::int from print_job j where j.printer_id = p.id and j.status in ('queued', 'claimed')) as queued,
              (select count(*)::int from print_job j where j.printer_id = p.id and j.status = 'failed' and j.created_at > now() - interval '1 day') as failed_24h
         from printer p join agent a on a.id = p.agent_id where a.status = 'active' order by p.kind, p.name`,
    )).rows);
  }

  /** SPC-002: one 50 x 25 mm label per specimen, sent to a label printer on an agent. */
  printLabels(tenantId: string, userId: string, specimenIds: string[], printerId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const printer = (await tx.query(`select id, kind from printer where id = $1`, [printerId])).rows[0];
      if (!printer) throw new NotFoundException({ code: 'printer_not_found', message: 'Printer not found' });
      const jobs: string[] = [];
      for (const id of specimenIds) {
        const s = (await tx.query(
          `select s.accession_no, s.container, s.collected_at, o.patient_snapshot, o.patient_age_days, o.branch_id,
                  array_agg(i.test_code order by i.sort) filter (where not i.cancelled) as tests
             from specimen s join lab_order o on o.id = s.order_id
             join specimen_item si on si.specimen_id = s.id join order_item i on i.id = si.order_item_id
            where s.id = $1 group by s.id, o.id`,
          [id],
        )).rows[0];
        if (!s) throw new NotFoundException({ code: 'specimen_not_found', message: 'Specimen not found' });
        const jobId = newId();
        await tx.query(
          `insert into print_job (id, tenant_id, branch_id, printer_id, data, label, created_by) values ($1,$2,$3,$4,$5,$6,$7)`,
          [jobId, tenantId, s.branch_id, printerId, labelZpl(s), s.accession_no, userId],
        );
        jobs.push(jobId);
      }
      return { jobs };
    });
  }

  labelFor(tenantId: string, specimenId: string) {
    return this.db.tx(tenantId, async (tx) => {
      const s = (await tx.query(
        `select s.accession_no, s.container, s.collected_at, o.patient_snapshot, o.patient_age_days,
                array_agg(i.test_code order by i.sort) filter (where not i.cancelled) as tests
           from specimen s join lab_order o on o.id = s.order_id
           join specimen_item si on si.specimen_id = s.id join order_item i on i.id = si.order_item_id
          where s.id = $1 group by s.id, o.id`,
        [specimenId],
      )).rows[0];
      if (!s) throw new NotFoundException();
      return labelZpl(s);
    });
  }
}

const sha256Buf = (s: string) => createHash('sha256').update(s).digest();
const agentUnauthorized = () => new UnauthorizedException({ code: 'agent_unauthenticated', message: 'Unknown, revoked or invalid agent credential' });
