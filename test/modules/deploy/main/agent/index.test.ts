import { beforeEach, expect, it } from 'vitest';
import { ToolError } from '../../../../../src/core/capabilities/domain-tools';
import { provideTestHostPorts } from '../../../../core/host-mock';
import { deployDomain } from '../../../../../src/modules/deploy/main/agent';
import { recordDeployment, type Deployment } from '../../../../../src/modules/deploy/main/registry';
import { memoryDatabase } from '../fake-platform';

const deployment: Deployment = {
  provider: 'vercel',
  name: 'my-site',
  projectRef: 'prj_1',
  url: 'https://my-site.vercel.app',
  customDomain: null,
  workspaceDir: '/workspace/site',
  projectId: null,
  sessionId: 'session-1',
  state: {
    status: 'ready',
    deployId: 'dpl_1',
    fileCount: 1,
    totalBytes: 10,
    ignored: [],
    findings: [],
    spa: false,
    deployedAt: '2026-12-16T00:00:00.000Z',
  },
};

function card(siteId: string) {
  const { confirmation } = deployDomain.commands.site_delete;
  if (!confirmation) throw new Error('site_delete has no confirmation card');
  return confirmation({ siteId });
}

beforeEach(() => {
  const db = memoryDatabase();
  provideTestHostPorts({ database: () => db });
});

it('marks site_delete as a restricted write and names the site on its confirmation card', () => {
  expect(deployDomain.commands.site_delete.effect).toBe('restrictedWrite');
  const site = recordDeployment(deployment);
  expect(card(site.id)).toEqual({
    title: '删除网站',
    fields: [
      { label: '平台', value: 'Vercel' },
      { label: '网站', value: 'my-site' },
      { label: '网址', value: 'https://my-site.vercel.app' },
      {
        label: '影响',
        value: '会删除 Vercel 上的这个项目，网站随即下线，删除后无法恢复，并移除本机登记。',
      },
    ],
  });

  const custom = recordDeployment({
    ...deployment,
    projectRef: 'prj_2',
    customDomain: 'www.example.test',
  });
  expect(card(custom.id).fields).toContainEqual({
    label: '网址',
    value: 'https://www.example.test',
  });
});

it('refuses to build a card for an unknown or malformed site id', () => {
  expect(() => card('6f1c1d36-1f1e-4a49-9d1c-8a2b7a3e5c11')).toThrow(ToolError);
  expect(() => card('nope')).toThrow();
});

it('asks before binding a domain and adds the filing line only for EdgeOne', () => {
  const { effect, confirmation } = deployDomain.commands.site_domain_bind;
  expect(effect).toBe('restrictedWrite');
  if (!confirmation) throw new Error('site_domain_bind has no confirmation card');
  const vercel = recordDeployment(deployment);
  const edgeone = recordDeployment({ ...deployment, provider: 'edgeone', projectRef: 'pages-1' });

  const labels = (siteId: string) =>
    confirmation({ siteId, apex: 'Example.test', subdomain: 'Blog' }).fields.map(
      (field) => field.label,
    );

  expect(
    confirmation({ siteId: vercel.id, apex: 'example.test', subdomain: 'blog' }).fields,
  ).toContainEqual({ label: '域名', value: 'blog.example.test' });
  expect(
    confirmation({ siteId: vercel.id, apex: 'example.test', subdomain: '@' }).fields,
  ).toContainEqual({ label: '域名', value: 'example.test' });
  expect(labels(vercel.id)).toEqual(['平台', '网站', '域名', '冲突检查', '解析', '影响']);
  expect(labels(edgeone.id)).toEqual(['平台', '网站', '域名', '冲突检查', '解析', '备案', '影响']);
  expect(() =>
    confirmation({ siteId: vercel.id, apex: 'example.test', subdomain: 'not a name' }),
  ).toThrow();
});
