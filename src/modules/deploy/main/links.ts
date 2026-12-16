import type { DeployedSite, SiteLink } from '../contract';
import { edgeonePreviewLink } from './adapters/edgeone';
import { credentialFor } from './credentials';

/** The link to hand a visitor: a freshly signed preview link when the saved address only opens with one. */
export async function visitorLink(site: DeployedSite, signal: AbortSignal): Promise<SiteLink> {
  if (
    site.lastState.access?.kind === 'preview' &&
    (site.provider === 'edgeone' || site.provider === 'edgeone-china')
  )
    return edgeonePreviewLink(
      site.provider === 'edgeone' ? 'global' : 'china',
      credentialFor(site.provider),
      new URL(site.url).host,
      signal,
    );
  return { url: site.url, expiresAt: null };
}
