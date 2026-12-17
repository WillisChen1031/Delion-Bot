import { randomUUID } from 'node:crypto';
import { emit, hostPorts } from '../../../core/ports';
import { toolError } from '../../../core/capabilities/domain-tools';
import {
  deployContract,
  siteProvider,
  siteStateSchema,
  type DeployedSite,
  type SiteProvider,
  type SiteState,
} from '../contract';

interface Row {
  id: string;
  provider: string;
  name: string;
  project_ref: string;
  url: string;
  custom_domain: string | null;
  pending_domain: string | null;
  pending_state: string | null;
  workspace_dir: string;
  project_id: string | null;
  session_id: string | null;
  last_state: string;
  created_at: string;
  updated_at: string;
}

const columns =
  'id, provider, name, project_ref, url, custom_domain, pending_domain, pending_state, workspace_dir, project_id, session_id, last_state, created_at, updated_at';

const database = () => hostPorts().database();

function site(row: Row): DeployedSite {
  return {
    id: row.id,
    provider: siteProvider.parse(row.provider),
    name: row.name,
    projectRef: row.project_ref,
    url: row.url,
    customDomain: row.custom_domain,
    pendingDomain: row.pending_domain,
    pendingState: row.pending_domain
      ? row.pending_state === 'certificate'
        ? 'certificate'
        : 'pending'
      : null,
    workspaceDir: row.workspace_dir,
    projectId: row.project_id,
    sessionId: row.session_id,
    lastState: siteStateSchema.parse(JSON.parse(row.last_state)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listSites(): DeployedSite[] {
  return (
    database()
      .prepare(`SELECT ${columns} FROM deployed_sites ORDER BY updated_at DESC, id`)
      .all() as Row[]
  ).map(site);
}

export function findSite(id: string): DeployedSite | null {
  const row = database().prepare(`SELECT ${columns} FROM deployed_sites WHERE id=?`).get(id) as
    Row | undefined;
  return row ? site(row) : null;
}

export function getSite(id: string): DeployedSite {
  const found = findSite(id);
  if (!found)
    throw toolError('NOT_FOUND', `没有登记 id 为 ${id} 的网站。先用 site_list 查看已登记的网站。`);
  return found;
}

export function siteByRef(provider: SiteProvider, projectRef: string): DeployedSite | null {
  const row = database()
    .prepare(`SELECT ${columns} FROM deployed_sites WHERE provider=? AND project_ref=?`)
    .get(provider, projectRef) as Row | undefined;
  return row ? site(row) : null;
}

export function sitesByName(provider: SiteProvider, name: string): DeployedSite[] {
  return (
    database()
      .prepare(
        `SELECT ${columns} FROM deployed_sites WHERE provider=? AND name=? ORDER BY updated_at DESC, id`,
      )
      .all(provider, name) as Row[]
  ).map(site);
}

export interface Deployment {
  siteId?: string;
  provider: SiteProvider;
  name: string;
  projectRef: string;
  url: string;
  customDomain: string | null;
  workspaceDir: string;
  projectId: string | null;
  sessionId: string | null;
  state: SiteState;
}

export function recordDeployment(deployment: Deployment): DeployedSite {
  const now = new Date().toISOString();
  const db = database();
  const existing = deployment.siteId
    ? findSite(deployment.siteId)
    : siteByRef(deployment.provider, deployment.projectRef);
  const id = existing?.id ?? randomUUID();
  const state = JSON.stringify(siteStateSchema.parse(deployment.state));
  db.transaction(() => {
    if (existing)
      db.prepare(
        `UPDATE deployed_sites SET provider=?, name=?, project_ref=?, url=?, custom_domain=?, workspace_dir=?, project_id=?, session_id=?, last_state=?, updated_at=? WHERE id=?`,
      ).run(
        deployment.provider,
        deployment.name,
        deployment.projectRef,
        deployment.url,
        deployment.customDomain,
        deployment.workspaceDir,
        deployment.projectId,
        deployment.sessionId,
        state,
        now,
        id,
      );
    else
      db.prepare(
        `INSERT INTO deployed_sites (${columns}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        id,
        deployment.provider,
        deployment.name,
        deployment.projectRef,
        deployment.url,
        deployment.customDomain,
        null,
        null,
        deployment.workspaceDir,
        deployment.projectId,
        deployment.sessionId,
        state,
        now,
        now,
      );
  })();
  emit(deployContract, 'sites', undefined);
  return getSite(id);
}

export function setCustomDomain(id: string, domain: string | null): void {
  if (findSite(id)?.customDomain === domain) return;
  database().prepare('UPDATE deployed_sites SET custom_domain=? WHERE id=?').run(domain, id);
  emit(deployContract, 'sites', undefined);
}

export function setPendingDomain(
  id: string,
  domain: string | null,
  state: 'pending' | 'certificate' = 'pending',
): void {
  const saved = findSite(id);
  const next = domain ? state : null;
  if (saved?.pendingDomain === domain && saved.pendingState === next) return;
  database()
    .prepare('UPDATE deployed_sites SET pending_domain=?, pending_state=? WHERE id=?')
    .run(domain, next, id);
  emit(deployContract, 'sites', undefined);
}

export function forgetSite(id: string): void {
  database().prepare('DELETE FROM deployed_sites WHERE id=?').run(id);
  emit(deployContract, 'sites', undefined);
}
