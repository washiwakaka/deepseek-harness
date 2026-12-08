import { describe, expect, it } from 'vitest'
import { FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import {
  DEVICE_PROTOCOL_VERSION,
  DEVICE_RPC_SCHEMAS,
  DeviceError,
  DeviceId,
  PairingCode,
  PairExchangeRequestSchema,
  PairExchangeResponseSchema,
  TunnelRequestId,
  TunnelStreamId,
  containsPlatformPath,
  encodeTunnelFrame,
  errorToWire,
  fileUrlForPlatformPath,
  isPathWithinRoots,
  normalizePlatformPath,
  parseTunnelFrame,
  wireToError,
  wireToFsDeleteOutcome,
  wireToFsDirEntry,
  wireToFsEditOutcome,
  wireToFsEditRequest,
  wireToFsInfo,
  wireToFsMoveOutcome,
  wireToFsPathInfo,
  wireToFsTarget,
  wireToFsWriteBytesOutcome,
  wireToFsWriteIntent,
  wireToFsWriteOutcome,
} from '../src/index.ts'

describe('device-protocol branded ids and errors', () => {
  it('brands ids cleanly and preserves error codes', () => {
    expect(DeviceId('dev-1')).toBe('dev-1')
    expect(PairingCode('PAIR-1234')).toBe('PAIR-1234')
    expect(TunnelRequestId('req-1')).toBe('req-1')
    expect(TunnelStreamId('stream-1')).toBe('stream-1')

    const err = new DeviceError('device disconnected', 'DEVICE_OFFLINE')
    expect(err.name).toBe('DeviceError')
    expect(err.code).toBe('DEVICE_OFFLINE')
    expect(err.message).toBe('device disconnected')
  })

  it('round-trips FsError, DeviceError, and unknown errors across wire format', () => {
    const fsErr = new FsError('missing', 'FS_NOT_FOUND')
    const fsWire = errorToWire(fsErr)
    expect(fsWire).toEqual({ domain: 'fs', code: 'FS_NOT_FOUND', message: 'missing' })
    const fsRestored = wireToError(fsWire)
    expect(fsRestored).toBeInstanceOf(FsError)
    expect(fsRestored.code).toBe('FS_NOT_FOUND')

    const devErr = new DeviceError('denied', 'DEVICE_ROOT_DENIED')
    const devWire = errorToWire(devErr)
    expect(devWire).toEqual({ domain: 'device', code: 'DEVICE_ROOT_DENIED', message: 'denied' })
    const devRestored = wireToError(devWire)
    expect(devRestored).toBeInstanceOf(DeviceError)
    expect(devRestored.code).toBe('DEVICE_ROOT_DENIED')

    expect(errorToWire(new Error('boom'))).toEqual({
      domain: 'device',
      code: 'DEVICE_INTERNAL_ERROR',
      message: 'boom',
    })
    expect(errorToWire('plain failure')).toEqual({
      domain: 'device',
      code: 'DEVICE_INTERNAL_ERROR',
      message: 'plain failure',
    })

    const unknownFs = wireToError({ domain: 'fs', code: 'NOT_A_REAL_CODE', message: 'weird' })
    expect(unknownFs).toBeInstanceOf(DeviceError)
    expect(unknownFs.code).toBe('DEVICE_INTERNAL_ERROR')

    const unknownDev = wireToError({ domain: 'device', code: 'NOT_A_REAL_CODE', message: 'weird2' })
    expect(unknownDev).toBeInstanceOf(DeviceError)
    expect(unknownDev.code).toBe('DEVICE_INTERNAL_ERROR')
  })
})

describe('device-protocol frames', () => {
  it('encodes and parses valid tunnel frames', () => {
    const frames = [
      {
        type: 'hello' as const,
        protocolVersion: DEVICE_PROTOCOL_VERSION,
        deviceId: 'dev-1',
        deviceToken: 'tok-secret',
        deviceName: 'MacBook Pro',
        platform: 'darwin' as const,
        arch: 'arm64',
        runnerVersion: '0.2.3',
        roots: [{ path: '/Users/alice/repo', label: 'repo' }],
        capabilities: { fs: true, proc: true, shell: 'bash' as const, bashPath: '/bin/bash' },
      },
      {
        type: 'hello.ack' as const,
        protocolVersion: DEVICE_PROTOCOL_VERSION,
        deviceId: 'dev-1',
        heartbeatIntervalMs: 15_000,
        leaseTimeoutMs: 45_000,
      },
      { type: 'ping' as const, ts: 1000 },
      { type: 'pong' as const, ts: 1000 },
      { type: 'roots.updated' as const, roots: [{ path: '/Users/alice/repo' }] },
      { type: 'rpc.req' as const, reqId: 'r1', method: 'roots.list', params: {} },
      { type: 'rpc.res' as const, reqId: 'r1', ok: true as const, result: { roots: [] } },
      {
        type: 'rpc.res' as const,
        reqId: 'r2',
        ok: false as const,
        error: { domain: 'device' as const, code: 'DEVICE_OFFLINE', message: 'gone' },
      },
      { type: 'rpc.cancel' as const, reqId: 'r1' },
      { type: 'stream.data' as const, streamId: 's1', seq: 0, base64: 'aGVsbG8=' },
      { type: 'stream.end' as const, streamId: 's1' },
    ]

    for (const frame of frames) {
      const encoded = encodeTunnelFrame(frame)
      expect(parseTunnelFrame(encoded)).toEqual(frame)
    }
  })

  it('rejects malformed JSON and invalid frame payloads with DEVICE_RPC_INVALID', () => {
    expect(() => parseTunnelFrame('{broken')).toThrow(DeviceError)
    try {
      parseTunnelFrame('{broken')
    } catch (err) {
      expect(err).toBeInstanceOf(DeviceError)
      expect((err as DeviceError).code).toBe('DEVICE_RPC_INVALID')
    }

    expect(() => parseTunnelFrame(JSON.stringify({ type: 'unknown' }))).toThrow(DeviceError)
    expect(() => parseTunnelFrame(JSON.stringify({ type: 'ping', ts: -5 }))).toThrow(DeviceError)
  })
})

describe('device-protocol RPC and pairing schemas', () => {
  it('validates pairing payloads and converts wire fs types', () => {
    const req = PairExchangeRequestSchema.parse({
      pairingCode: 'ABCD-1234',
      deviceName: 'Dev Laptop',
      platform: 'linux',
      arch: 'x64',
      runnerVersion: '0.2.3',
      roots: [{ path: '/home/dev/app' }],
      capabilities: { fs: true, proc: true, shell: 'bash' },
    })
    expect(req.deviceName).toBe('Dev Laptop')

    const res = PairExchangeResponseSchema.parse({
      deviceId: 'dev-1',
      deviceToken: 'secret',
      tunnelPath: '/api/device-tunnel',
      ownerAccountId: 'acct-1',
    })
    expect(res.ownerAccountId).toBe('acct-1')

    expect(wireToFsTarget({ targetKey: '/a/b', displayPath: '/a/b' })).toEqual({
      targetKey: FsTargetKey('/a/b'),
      displayPath: '/a/b',
    })
    expect(wireToFsInfo({ version: 'v1', type: 'file', size: 12 })).toEqual({
      version: FsVersion('v1'),
      type: 'file',
      size: 12,
    })
    expect(wireToFsInfo({ version: 'v2', type: 'directory' })).toEqual({
      version: FsVersion('v2'),
      type: 'directory',
    })
    expect(wireToFsPathInfo({ version: 'v3', type: 'symlink', size: 4 })).toEqual({
      version: FsVersion('v3'),
      type: 'symlink',
      size: 4,
    })
    expect(wireToFsPathInfo({ version: 'v4', type: 'other' })).toEqual({
      version: FsVersion('v4'),
      type: 'other',
    })
    expect(
      wireToFsDirEntry({
        name: 'file.ts',
        type: 'file',
        target: { targetKey: '/a/file.ts', displayPath: '/a/file.ts' },
        version: 'v1',
        size: 10,
      }),
    ).toEqual({
      name: 'file.ts',
      type: 'file',
      target: { targetKey: FsTargetKey('/a/file.ts'), displayPath: '/a/file.ts' },
      version: FsVersion('v1'),
      size: 10,
    })
    expect(
      wireToFsDirEntry({
        name: 'sub',
        type: 'directory',
        target: { targetKey: '/a/sub', displayPath: '/a/sub' },
      }),
    ).toEqual({
      name: 'sub',
      type: 'directory',
      target: { targetKey: FsTargetKey('/a/sub'), displayPath: '/a/sub' },
    })

    expect(wireToFsWriteIntent({ kind: 'createIfAbsent' })).toEqual({ kind: 'createIfAbsent' })
    expect(wireToFsWriteIntent({ kind: 'replaceIfVersion', version: 'v1' })).toEqual({
      kind: 'replaceIfVersion',
      version: FsVersion('v1'),
    })
    expect(
      wireToFsWriteOutcome({ operation: 'create', version: 'v1', before: null, after: 'hi' }),
    ).toEqual({
      operation: 'create',
      version: FsVersion('v1'),
      before: null,
      after: 'hi',
    })
    expect(wireToFsWriteBytesOutcome({ operation: 'update', version: 'v2' })).toEqual({
      operation: 'update',
      version: FsVersion('v2'),
    })
    expect(wireToFsEditRequest({ oldString: 'a', newString: 'b', replaceAll: false })).toEqual({
      oldString: 'a',
      newString: 'b',
      replaceAll: false,
    })
    expect(wireToFsEditOutcome({ version: 'v3', before: 'a', after: 'b' })).toEqual({
      version: FsVersion('v3'),
      before: 'a',
      after: 'b',
    })
    expect(wireToFsDeleteOutcome({ before: 'old' })).toEqual({ before: 'old' })
    expect(
      wireToFsMoveOutcome({
        sourceBefore: 'x',
        destination: { operation: 'create', version: 'v4', before: null, after: 'x' },
        sourceDeleted: true,
      }),
    ).toEqual({
      sourceBefore: 'x',
      destination: { operation: 'create', version: FsVersion('v4'), before: null, after: 'x' },
      sourceDeleted: true,
    })
    expect(
      wireToFsMoveOutcome({
        sourceBefore: null,
        destination: { operation: 'update', version: 'v5', before: 'a', after: 'b' },
        sourceDeleted: false,
        sourceFailure: { code: 'FS_PERMISSION_DENIED', message: 'busy' },
      }),
    ).toEqual({
      sourceBefore: null,
      destination: { operation: 'update', version: FsVersion('v5'), before: 'a', after: 'b' },
      sourceDeleted: false,
      sourceFailure: { code: 'FS_PERMISSION_DENIED', message: 'busy' },
    })

    expect(
      DEVICE_RPC_SCHEMAS['proc.spawn'].params.parse({
        argv: ['/bin/bash', '-lc', 'echo hi'],
        cwd: '/repo',
        stdinMode: 'ignore',
        stdoutStreamId: 'out-1',
        stderrStreamId: 'err-1',
        graceMs: 3000,
      }).argv,
    ).toEqual(['/bin/bash', '-lc', 'echo hi'])
  })
})

describe('device-protocol cross-platform path helpers', () => {
  it('normalizes and checks containment on POSIX platforms', () => {
    expect(normalizePlatformPath('darwin', '/Users/alice/repo///')).toBe('/Users/alice/repo')
    expect(normalizePlatformPath('linux', '///')).toBe('/')

    expect(containsPlatformPath('darwin', '/Users/alice/repo', '/Users/alice/repo')).toBe(true)
    expect(containsPlatformPath('darwin', '/Users/alice/repo', '/Users/alice/repo/src/a.ts')).toBe(true)
    expect(containsPlatformPath('darwin', '/Users/alice/repo', '/Users/alice/repo2/a.ts')).toBe(false)
    expect(containsPlatformPath('linux', '/', '/etc/hosts')).toBe(true)

    expect(
      isPathWithinRoots('darwin', [{ path: '/Users/alice/repo' }], '/Users/alice/repo/README.md'),
    ).toBe(true)
    expect(isPathWithinRoots('darwin', [{ path: '/Users/alice/repo' }], '/Users/alice/other')).toBe(false)
  })

  it('normalizes and checks containment on Windows platforms with drive case-insensitivity', () => {
    expect(normalizePlatformPath('win32', 'c:\\Users\\Alice\\repo\\')).toBe('C:/Users/Alice/repo')
    expect(normalizePlatformPath('win32', 'c:\\')).toBe('C:/')
    expect(normalizePlatformPath('win32', 'd:')).toBe('D:/')
    expect(normalizePlatformPath('win32', '\\\\server\\share\\dir\\')).toBe('//server/share/dir')

    expect(containsPlatformPath('win32', 'C:\\Users\\Alice\\Repo', 'c:\\users\\alice\\repo\\src\\a.ts')).toBe(true)
    expect(containsPlatformPath('win32', 'C:\\Users\\Alice\\Repo', 'C:\\Users\\Alice\\Repo2\\a.ts')).toBe(false)
    expect(containsPlatformPath('win32', 'C:\\', 'c:\\Windows\\System32')).toBe(true)
    expect(containsPlatformPath('win32', 'C:\\Repo', 'D:\\Repo\\file.ts')).toBe(false)
  })

  it('encodes file:// URIs accurately for POSIX and Windows paths', () => {
    expect(fileUrlForPlatformPath('darwin', '/Users/alice/my repo/a#1.ts')).toBe(
      'file:///Users/alice/my%20repo/a%231.ts',
    )
    expect(fileUrlForPlatformPath('linux', 'relative/path')).toBe('file:///relative/path')
    expect(fileUrlForPlatformPath('win32', 'C:\\Users\\Alice\\my repo\\a.ts')).toBe(
      'file:///C:/Users/Alice/my%20repo/a.ts',
    )
    expect(fileUrlForPlatformPath('win32', 'C:\\')).toBe('file:///C:/')
    expect(fileUrlForPlatformPath('win32', '\\\\server\\share\\file (1).ts')).toBe(
      'file://server/share/file%20%281%29.ts',
    )
  })
})
