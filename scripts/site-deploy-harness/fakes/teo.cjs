'use strict';
const { hex, json, wrap } = require('./common.cjs');
const hosts = ['teo.tencentcloudapi.com', 'teo.intl.tencentcloudapi.com'];
let calls;
function reset() {
  calls = [];
}
reset();
const reply = (body) => json(200, { Response: { ...body, RequestId: hex(16) } });
const failure = (code, message) => reply({ Error: { Code: code, Message: message } });
async function dispatch(request, url) {
  if (request.method !== 'POST' || (url.pathname !== '/' && url.pathname !== ''))
    return json(404, { message: 'Not Found' });
  const action = request.headers.get('x-tc-action') ?? '';
  const credential = /Credential=([^/,\s]+)\//.exec(request.headers.get('authorization') ?? '');
  const signed = Boolean(credential) && request.headers.get('x-tc-version') === '2022-09-01';
  const rejected = !credential || credential[1].includes('bad');
  calls.push({ host: url.hostname, action, signed, rejected });
  if (!signed)
    return failure(
      'AuthFailure.SignatureFailure',
      'The provided credentials could not be validated.',
    );
  if (rejected) return failure('AuthFailure.SecretIdNotFound', 'The SecretId is not found.');
  switch (action) {
    case 'DescribeZones':
      return reply({ TotalCount: 0, Zones: [] });
    case 'DescribeHostCertificates':
      return reply({ TotalCount: 0, HostCertificates: [] });
    case 'ModifyHostsCertificate':
      return reply({});
    default:
      return failure('InvalidAction', `The action ${action} is not supported by this fake.`);
  }
}
module.exports = { hosts, handle: wrap('teo', dispatch), reset, inspect: () => calls };
