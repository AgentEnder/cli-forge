import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { generateDocumentationCommand } from './generate-documentation';
import { TestHarness } from '../../lib/test-harness';

describe('generateDocumentationCommand', () => {
  it('should not generate llms.txt when --no-llms is provided', async () => {
    const test = new TestHarness(generateDocumentationCommand);
    const { args } = await test.parse(['./some-cli', '--no-llms']);
    expect(args.llms).toBe(false);
  });

  it('should generate llms.txt by default', async () => {
    const test = new TestHarness(generateDocumentationCommand);
    const { args } = await test.parse(['./some-cli']);
    expect(args.llms).toBe(true);
  });

  describe('configOnly options', () => {
    let workdir: string;
    let outdir: string;

    beforeAll(async () => {
      workdir = mkdtempSync(join(tmpdir(), 'cli-forge-docs-'));
      outdir = join(workdir, 'docs');
      const publicApi = join(__dirname, '../../lib/public-api.ts');
      const cliPath = join(workdir, 'fixture-cli.ts');
      writeFileSync(
        cliPath,
        `import { cli } from ${JSON.stringify(publicApi)};

export default cli('fixture')
  .option('verbose', { type: 'boolean', description: 'Verbose output' })
  .option('logLevel', {
    type: 'string',
    configOnly: true,
    description: 'Log level',
    default: 'info',
    env: 'FIXTURE_LOG_LEVEL',
  })
  .option('secret', { type: 'string', configOnly: true, hidden: true })
  .command('serve', {
    builder: (cmd) =>
      cmd.option('cacheDir', {
        type: 'string',
        configOnly: true,
        description: 'Cache directory',
      }),
    handler: () => {},
  });
`
      );

      // TestHarness stubs handlers on the shared command instance, so load a
      // fresh copy of the module to run the real handler.
      vi.resetModules();
      const { generateDocumentationCommand: command } = await import(
        './generate-documentation.js'
      );

      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await command.forge([cliPath, '--output', outdir]);
      } finally {
        log.mockRestore();
      }
    });

    afterAll(() => {
      rmSync(workdir, { recursive: true, force: true });
    });

    it('renders configOnly options under Configuration Options in markdown', () => {
      const md = readFileSync(join(outdir, 'index.md'), 'utf-8');
      const [main, configSection] = md.split('## Configuration Options');

      expect(main).toContain('verbose');
      expect(main).not.toContain('logLevel');
      expect(configSection).toContain('logLevel');
      expect(configSection).toContain('info');
      expect(configSection).toContain('FIXTURE_LOG_LEVEL');
      expect(md).not.toContain('secret');
    });

    it('renders subcommand configOnly options under Configuration Options in markdown', () => {
      const md = readFileSync(join(outdir, 'serve.md'), 'utf-8');
      const [main, configSection] = md.split('## Configuration Options');

      expect(main).not.toContain('cacheDir');
      expect(configSection).toContain('cacheDir');
    });

    it('renders configOnly options under Configuration Options in llms.txt', () => {
      const llms = readFileSync(join(outdir, 'llms.txt'), 'utf-8');
      const [root, serve] = llms.split('## fixture serve');
      const [rootMain, rootConfig] = root.split('Configuration Options:');

      expect(rootMain).toContain('--verbose');
      expect(rootMain).not.toContain('--logLevel');
      expect(rootConfig).toContain('--logLevel <string>');
      expect(rootConfig).toContain('Default: "info"');
      expect(rootConfig).toContain('Env var: FIXTURE_LOG_LEVEL');
      expect(llms).not.toContain('secret');

      const [serveMain, serveConfig] = serve.split('Configuration Options:');
      expect(serveMain).not.toContain('--cacheDir');
      expect(serveConfig).toContain('--cacheDir <string>');
    });
  });
});
