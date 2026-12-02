import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import forge from 'node-forge';

/**
 * INS-001: each Branch Node is a small certificate authority for its own Device
 * Agents. The CA key stays in the node's data folder; agents trust this CA only
 * (pinned by fingerprint when they enrol), and the node trusts only the client
 * certificates it issued.
 */
export interface AgentCa {
  certPem: string;
  keyPem: string;
  /** SHA-256 of the CA certificate (hex, lower case): agents pin it when they enrol. */
  fingerprint: string;
  serverCertPem: string;
  serverKeyPem: string;
}

const CA_YEARS = 20;
const SERVER_YEARS = 5;
export const AGENT_CERT_DAYS = 2 * 365;

const der = (cert: forge.pki.Certificate) => Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary');
/** Same text as Node's `getPeerCertificate().fingerprint256`: upper-case hex pairs joined by ':'. */
export const fingerprint256 = (cert: forge.pki.Certificate) => createHash('sha256').update(der(cert)).digest('hex').toUpperCase().match(/../g)!.join(':');
const caFingerprint = (cert: forge.pki.Certificate) => createHash('sha256').update(der(cert)).digest('hex');
const serial = () => `01${randomBytes(15).toString('hex')}`; // positive, 128 bits of randomness

function years(n: number) {
  const now = new Date();
  const end = new Date(now);
  end.setFullYear(now.getFullYear() + n);
  return [new Date(now.getTime() - 5 * 60_000), end];
}

/** Loads the node's CA and its server certificate, creating them the first time. */
export function loadOrCreateAgentCa(dir: string, extraHosts: string[] = []): AgentCa {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const caCertFile = join(dir, 'agent-ca.pem');
  const caKeyFile = join(dir, 'agent-ca.key');
  if (!existsSync(caCertFile) || !existsSync(caKeyFile)) {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = serial();
    [cert.validity.notBefore, cert.validity.notAfter] = years(CA_YEARS);
    const name = [{ name: 'commonName', value: 'LIMS Branch Node agent CA' }, { name: 'organizationName', value: 'LIMS' }];
    cert.setSubject(name);
    cert.setIssuer(name);
    cert.setExtensions([
      { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
      { name: 'subjectKeyIdentifier' },
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    writeFileSync(caKeyFile, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
    writeFileSync(caCertFile, forge.pki.certificateToPem(cert));
  }
  const caCert = forge.pki.certificateFromPem(readFileSync(caCertFile, 'utf8'));
  const caKey = forge.pki.privateKeyFromPem(readFileSync(caKeyFile, 'utf8'));

  // The server certificate is reissued when missing or older than a year, so new LAN addresses are included.
  const srvCertFile = join(dir, 'agent-server.pem');
  const srvKeyFile = join(dir, 'agent-server.key');
  const fresh = existsSync(srvCertFile) && existsSync(srvKeyFile)
    && forge.pki.certificateFromPem(readFileSync(srvCertFile, 'utf8')).validity.notBefore.getTime() > Date.now() - 365 * 86_400_000;
  if (!fresh) {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = serial();
    [cert.validity.notBefore, cert.validity.notAfter] = years(SERVER_YEARS);
    cert.setSubject([{ name: 'commonName', value: 'LIMS Branch Node' }]);
    cert.setIssuer(caCert.subject.attributes);
    const ips = new Set(['127.0.0.1', ...Object.values(networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4').map((i) => i!.address)]);
    const names = new Set(['localhost', ...extraHosts.filter((h) => !/^\d+\.\d+\.\d+\.\d+$/.test(h))]);
    for (const h of extraHosts.filter((h) => /^\d+\.\d+\.\d+\.\d+$/.test(h))) ips.add(h);
    cert.setExtensions([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [...[...names].map((value) => ({ type: 2, value })), ...[...ips].map((ip) => ({ type: 7, ip }))] },
    ]);
    cert.sign(caKey, forge.md.sha256.create());
    writeFileSync(srvKeyFile, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
    writeFileSync(srvCertFile, forge.pki.certificateToPem(cert));
  }
  return {
    certPem: forge.pki.certificateToPem(caCert),
    keyPem: forge.pki.privateKeyToPem(caKey),
    fingerprint: caFingerprint(caCert),
    serverCertPem: readFileSync(srvCertFile, 'utf8'),
    serverKeyPem: readFileSync(srvKeyFile, 'utf8'),
  };
}

export class CsrError extends Error {}

/**
 * Signs an agent's certificate request. Whatever the request asks for, the
 * certificate names the agent (CN = agent id, O = tenant id) and allows client
 * authentication only.
 */
export function signAgentCsr(ca: AgentCa, csrPem: string, agentId: string, tenantId: string) {
  let csr: ReturnType<typeof forge.pki.certificationRequestFromPem>;
  try {
    csr = forge.pki.certificationRequestFromPem(csrPem);
  } catch {
    throw new CsrError('The certificate request could not be read');
  }
  if (!csr.verify()) throw new CsrError('The certificate request is not signed by its key');
  const caCert = forge.pki.certificateFromPem(ca.certPem);
  const cert = forge.pki.createCertificate();
  cert.publicKey = csr.publicKey as forge.pki.PublicKey;
  cert.serialNumber = serial();
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 5 * 60_000);
  cert.validity.notAfter = new Date(now.getTime() + AGENT_CERT_DAYS * 86_400_000);
  cert.setSubject([{ name: 'commonName', value: agentId }, { name: 'organizationName', value: tenantId }]);
  cert.setIssuer(caCert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, critical: true },
    { name: 'extKeyUsage', clientAuth: true },
  ]);
  cert.sign(forge.pki.privateKeyFromPem(ca.keyPem), forge.md.sha256.create());
  return { certPem: forge.pki.certificateToPem(cert), fingerprint: fingerprint256(cert), serial: cert.serialNumber, notAfter: cert.validity.notAfter };
}
