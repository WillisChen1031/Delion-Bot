import { Callout } from '../../../ui/Alert';
import { StatusPill } from '../../../ui/StatusPill';
import type { SavedCredential } from '../contract';

export function PermissionGaps({ result }: { result: SavedCredential }) {
  if (!result.gaps.length) return null;
  return (
    <Callout ref={(node) => node?.scrollIntoView({ block: 'nearest' })} role="status" tone="info">
      <p>已保存。这个 Token 还缺下面的权限，到平台上补好后再保存一次就能确认：</p>
      <ul className="mt-2 grid gap-2">
        {result.gaps.map((gap) => (
          <li className="grid gap-0.5" key={gap.name}>
            <span className="flex flex-wrap items-center gap-2 font-semibold">
              {gap.name}
              <StatusPill size="sm" tone={gap.required ? 'red' : 'neutral'}>
                {gap.need}
              </StatusPill>
            </span>
            <span>{gap.why}</span>
          </li>
        ))}
      </ul>
    </Callout>
  );
}
