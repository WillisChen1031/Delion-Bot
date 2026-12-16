import type { AccessHint } from '../access';
import type { SiteFile } from '../site-files';

export interface AdapterContext {
  signal: AbortSignal;
  progress(stage: string): void;
  pollMs?: number;
}

export interface DeployRequest {
  name: string;
  files: SiteFile[];
  spa: boolean;
  projectRef: string | null;
}

export interface DeployResult {
  projectRef: string;
  name: string;
  url: string;
  customDomain: string | null;
  deployId: string | null;
  /** A link that opens the site for a limited time when `url` itself does not (EdgeOne). */
  previewUrl?: string;
  previewExpiresAt?: string;
  /** This deployment's own address, kept apart from the address visitors should use (Vercel). */
  deploymentUrl?: string;
  access?: AccessHint;
}

export interface Adapter<Credential> {
  verify(credential: Credential, signal: AbortSignal): Promise<void>;
  exists(credential: Credential, name: string, signal: AbortSignal): Promise<boolean>;
  deploy(
    credential: Credential,
    request: DeployRequest,
    context: AdapterContext,
  ): Promise<DeployResult>;
  remove(
    credential: Credential,
    projectRef: string,
    signal: AbortSignal,
  ): Promise<'removed' | 'missing'>;
}

export async function pool<T>(
  items: T[],
  limit: number,
  run: (item: T, index: number) => Promise<void>,
) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      await run(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
