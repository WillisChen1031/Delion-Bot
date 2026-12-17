import { shell } from 'electron';
import type { EdgeOneProvider, SiteProvider } from '../contract';

const tokenPages = {
  cloudflare:
    'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%5D&accountId=%2A&zoneId=all&name=Delion%20Bot',
  netlify: 'https://app.netlify.com/user/applications/personal',
  vercel: 'https://vercel.com/account/settings/tokens',
  edgeone: 'https://console.tencentcloud.com/edgeone/makers',
  'edgeone-china': 'https://console.cloud.tencent.com/edgeone/makers?tab=settings',
} satisfies Record<SiteProvider, string>;

export function openTokenPage(provider: SiteProvider) {
  return shell.openExternal(tokenPages[provider]);
}

export const certificateKeyPages = {
  edgeone: 'https://console.tencentcloud.com/cam',
  'edgeone-china': 'https://console.cloud.tencent.com/cam',
} satisfies Record<EdgeOneProvider, string>;

export function openCertificateKeyPage(provider: EdgeOneProvider) {
  return shell.openExternal(certificateKeyPages[provider]);
}
