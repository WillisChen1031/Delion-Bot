import { describe, expect, it } from 'vitest';
import { permissionNames } from '../../../../src/modules/deploy/main/permissions';
import { guides } from '../../../../src/modules/deploy/view/guides';

const providers = {
  cloudflareScripts: 'cloudflare',
  cloudflareZones: 'cloudflare',
  cloudflareRoutes: 'cloudflare',
  netlifyOwner: 'netlify',
  vercelScope: 'vercel',
  vercelRole: 'vercel',
  vercelCreateProject: 'vercel',
  vercelProduction: 'vercel',
  vercelProtection: 'vercel',
  edgeoneSubAccount: 'edgeone',
} as const;

describe('credential guides', () => {
  it('use the same permission names as the save-time permission check', () => {
    for (const [key, name] of Object.entries(permissionNames)) {
      const provider = providers[key as keyof typeof providers];
      expect(provider, key).toBeDefined();
      const guide = guides[provider];
      const text = [
        ...guide.permissions.flatMap((permission) => [permission.name, permission.why]),
        guide.access ?? '',
      ].join('\n');
      expect(text, key).toContain(name);
    }
  });

  it('list each checked permission as its own row where the check names it as a row', () => {
    const rows = (provider: keyof typeof guides) =>
      guides[provider].permissions.map((permission) => permission.name);
    expect(rows('cloudflare')).toEqual(
      expect.arrayContaining([
        permissionNames.cloudflareScripts,
        permissionNames.cloudflareZones,
        permissionNames.cloudflareRoutes,
      ]),
    );
    expect(rows('netlify')).toContain(permissionNames.netlifyOwner);
    expect(rows('vercel')).toEqual([permissionNames.vercelScope, permissionNames.vercelRole]);
    expect(rows('edgeone')).toContain(permissionNames.edgeoneSubAccount);
    expect(rows('edgeone-china')).toContain(permissionNames.edgeoneSubAccount);
  });
});
