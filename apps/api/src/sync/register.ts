import { FetchFn, registerWithCloud } from './cloud-client';
import { NodeIdentity, newSigningKeyPair } from './node-identity';
import { APP_VERSION } from './sync-worker.service';

/** Creates this node's signing key, registers it with the cloud and returns the identity to store. */
export async function registerNode(cloudUrl: string, enrollmentToken: string, fetchFn?: FetchFn): Promise<NodeIdentity> {
  const keys = newSigningKeyPair();
  const r = await registerWithCloud(cloudUrl, enrollmentToken, keys.publicKeyDer, APP_VERSION, fetchFn);
  return {
    node_id: r.node_id,
    tenant_id: r.tenant_id,
    branch_id: r.branch_id,
    cloud_url: cloudUrl,
    secret: r.secret,
    private_key_pem: keys.privateKeyPem,
  };
}
