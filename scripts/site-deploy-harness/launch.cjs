const { app, protocol, net, safeStorage } = require('electron');
const { appendFileSync, mkdirSync, realpathSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { dirname, join, resolve } = require('node:path');

const mode = process.env.HARNESS_MODE === 'live' ? 'live' : 'fake';
if (mode === 'live' && !process.env.DELION_TEST_HOME) {
  console.error(
    'HARNESS_MODE=live needs DELION_TEST_HOME set to the profile that holds your credentials.',
  );
  process.exit(2);
}
if (process.env.CDP_PORT)
  app.commandLine.appendSwitch('remote-debugging-port', process.env.CDP_PORT);

const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};
const rest = process.argv.slice(
  process.argv.findIndex((argument) => real(argument) === real(__filename)) + 1,
);
const root = resolve(rest.find((argument) => !argument.startsWith('-')) || '.');
const home = resolve(process.env.DELION_TEST_HOME || '/tmp/delion-site-harness/profile');
mkdirSync(home, { recursive: true });
app.setPath('appData', home);
app.setPath('documents', join(home, 'Documents'));
const platformLog = resolve(process.env.PLATFORM_LOG || join(dirname(home), 'platform.log'));
const platformState = resolve(
  process.env.PLATFORM_STATE || join(dirname(home), 'platform-state.json'),
);
console.log(`Harness mode: ${mode}`);
console.log(`Profile: ${home}`);

if (process.platform === 'linux' && mode === 'fake')
  void app.whenReady().then(() => safeStorage.setUsePlainTextEncryption?.(true));

if (mode === 'fake') {
  const fakes = require('./fakes/index.cjs');
  console.log(`Fake platforms on, log: ${platformLog}`);
  const log = (entry) =>
    appendFileSync(platformLog, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  const browserAdded = /^(sec-|origin$|referer$)/;
  void app.whenReady().then(async () => {
    const echo = http.createServer((incoming, outgoing) => {
      incoming.resume();
      incoming.on('end', () => outgoing.end('ok'));
    });
    await new Promise((done) => echo.listen(0, '127.0.0.1', done));
    const probe = `http://127.0.0.1:${echo.address().port}/`;
    const refusal = async (request) => {
      const fromPage = request.headers.has('sec-fetch-mode');
      const headers = [...request.headers].filter(
        ([name]) => !fromPage || !browserAdded.test(name),
      );
      try {
        await (await net.fetch(probe, { headers, bypassCustomProtocolHandlers: true })).text();
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    protocol.handle('https', async (request) => {
      const url = new URL(request.url);
      if (fakes.covers(url.hostname)) {
        const refused = await refusal(request);
        if (refused) {
          log({
            platform: 'refused',
            host: url.hostname,
            method: request.method,
            path: url.pathname,
            action: request.headers.get('x-tc-action') ?? undefined,
            status: 'refused',
            reason: refused,
            headers: [...request.headers.keys()],
          });
          throw new Error(refused);
        }
      }
      const routed = await fakes.route(request, (entry) =>
        log({ ...entry, authorization: request.headers.has('authorization') ? 'sent' : 'none' }),
      );
      if (!routed) return net.fetch(request, { bypassCustomProtocolHandlers: true });
      writeFileSync(platformState, `${JSON.stringify(fakes.inspect(), null, 2)}\n`);
      return routed;
    });
  });
} else {
  console.log(
    'Live mode: requests go to the real platforms with the credentials saved in this profile.',
  );
}

app.once('browser-window-created', (_event, window) => {
  window.webContents.once('did-finish-load', () => {
    void configure(window).catch((error) => console.error('configure failed', error));
  });
});
require(join(root, 'out/main/index.cjs'));

async function configure(window) {
  const call = (expression) =>
    window.webContents.executeJavaScript(`(async () => ${expression})()`);
  const invoke = (channel, input) =>
    call(
      `window.delionBot.bridge.invoke(${JSON.stringify(channel)}, ${input === undefined ? 'undefined' : JSON.stringify(input)})`,
    );
  const providers = await invoke('llm:list');
  if (!providers.some((provider) => provider.name === 'mock'))
    await invoke('llm:save', {
      name: 'mock',
      api: 'openai-completions',
      baseUrl: process.env.MOCK_BASE_URL || 'http://127.0.0.1:18765/v1',
      apiKey: 'test-only',
      models: ['mock-model'],
    });
  console.log('Mock model provider ready');
}
