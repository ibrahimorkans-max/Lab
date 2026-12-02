import { createServer, Server } from 'node:https';
import { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { AgentCa, loadOrCreateAgentCa } from './agent-ca';
import { InstrumentsService } from './instruments.service';

/**
 * INS-001: the Device Agents' door into the Branch Node. A second listener on the
 * same application, over TLS, that asks every client for a certificate from the
 * node's own CA. Agent routes accept only a verified certificate of an active
 * agent; enrolment is the one call made before an agent has one.
 */
export async function startAgentGateway(app: INestApplication, opts: { port: number; host?: string; dir: string; hosts?: string[] }): Promise<{ server: Server; port: number; ca: AgentCa }> {
  const ca = loadOrCreateAgentCa(opts.dir, opts.hosts ?? []);
  app.get(InstrumentsService).useCa(ca);
  const server = createServer(
    {
      key: ca.serverKeyPem,
      // The CA travels with the server certificate: an enrolling agent checks it against the fingerprint in its code.
      cert: `${ca.serverCertPem.trim()}\n${ca.certPem.trim()}\n`,
      ca: [ca.certPem],
      requestCert: true,
      // Checked per request: enrolment comes without a certificate; everything else needs one.
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
    },
    app.getHttpAdapter().getInstance(),
  );
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(opts.port, opts.host ?? '0.0.0.0', () => resolve()));
  return { server, port: (server.address() as AddressInfo).port, ca };
}
