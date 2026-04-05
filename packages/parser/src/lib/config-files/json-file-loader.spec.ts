import { win32 } from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import {
  FileSystemProvider,
  MemoryFileSystemProvider,
  getFileSystemProvider,
  setFileSystemProvider,
} from '../environment-provider.js';
import {
  getJsonFileConfigLoader,
  JsonFileConfigLoader,
} from './json-file-loader.js';
import { isAggregateConfigProvider } from './aggregate-config-provider.js';

function win32FileSystem(files: string[]): FileSystemProvider {
  return {
    existsSync: (p) => files.includes(p),
    readFileSync: () => '{}',
    writeFileSync: () => undefined,
    writeFile: async () => undefined,
    appendFileSync: () => undefined,
    readdirSync: () => [],
    mkdirSync: () => undefined,
    join: win32.join,
    resolve: win32.resolve,
    dirname: win32.dirname,
    basename: win32.basename,
  };
}

describe('getJsonFileConfigLoader', () => {
  const originalFs = getFileSystemProvider();

  afterEach(() => {
    setFileSystemProvider(originalFs);
  });

  it('should return a ConfigurationProvider for a single filename', () => {
    const loader = getJsonFileConfigLoader('config.json');
    expect(isAggregateConfigProvider(loader)).toBe(false);
    expect(loader).toHaveProperty('resolve');
  });

  it('should return an AggregateConfigProvider for multiple filenames', () => {
    const loader = getJsonFileConfigLoader(['config.json', 'alt.config.json']);
    expect(isAggregateConfigProvider(loader)).toBe(true);
  });

  it('should resolve an absolute Windows path from an unrelated directory', () => {
    const configPath = 'C:\\Users\\me\\my-app.config.json';
    setFileSystemProvider(win32FileSystem([configPath]));

    const loader = getJsonFileConfigLoader(configPath);

    expect(loader.resolve('D:\\work\\project')).toBe(configPath);
  });

  it('should restart at an absolute segment in MemoryFileSystemProvider.resolve', () => {
    const fs = new MemoryFileSystemProvider();

    expect(fs.resolve('/work/project', '/home/me/a.json')).toBe(
      '/home/me/a.json'
    );
    expect(fs.resolve('/work/project', '..', 'a.json')).toBe('/work/a.json');
  });

  it('should resolve an absolute path with the in-memory file system', () => {
    setFileSystemProvider(
      new MemoryFileSystemProvider({ '/home/me/my-app.config.json': '{}' })
    );

    const loader = getJsonFileConfigLoader('/home/me/my-app.config.json');

    expect(loader.resolve('/work/project')).toBe('/home/me/my-app.config.json');
  });

  it('should still walk up from the search directory for a relative filename', () => {
    setFileSystemProvider(
      new MemoryFileSystemProvider({ '/work/my-app.config.json': '{}' })
    );

    const loader = getJsonFileConfigLoader('my-app.config.json');

    expect(loader.resolve('/work/project/nested')).toBe(
      '/work/my-app.config.json'
    );
  });

  it('should construct multiple leaf providers for multiple filenames', () => {
    const loaders = new JsonFileConfigLoader({
      filename: ['config.json', 'alt.config.json'],
    });

    expect(Array.isArray(loaders)).toBe(true);
    expect(loaders).toHaveLength(2);
    expect(loaders[0]).toHaveProperty('resolve');
    expect(isAggregateConfigProvider(loaders[0])).toBe(false);
  });
});
