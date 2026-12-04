import { spawnSync } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 证书私钥只放在项目内独立钥匙串，构建文件白名单不会包含这些材料。
const root = fileURLToPath(new URL('../', import.meta.url))
export const signingDirectory = join(root, '.local-signing')
export const localKeychain = join(signingDirectory, 'shitie.keychain-db')
export const localCertificate = join(signingDirectory, 'certificate.pem')
const passwordFile = join(signingDirectory, 'keychain-password')
const identityFile = join(signingDirectory, 'identity.sha1')

// 不输出进程参数，防止钥匙串密码出现在构建日志。
function run(command, args, password = '') {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.error || result.status !== 0) throw new Error(`${command} 执行失败：${(result.stderr ?? '').replaceAll(password || '\0', '[redacted]').trim()}`)
  return result.stdout
}

export function prepareLocalSigning() {
  if (existsSync(identityFile)) return readFileSync(identityFile, 'utf8').trim()
  mkdirSync(signingDirectory, { recursive: true, mode: 0o700 })
  chmodSync(signingDirectory, 0o700)
  const password = randomBytes(36).toString('base64url')
  writeFileSync(passwordFile, password, { mode: 0o600 })
  const privateKey = join(signingDirectory, 'private-key.pem')
  const p12 = join(signingDirectory, 'identity.p12')
  const original = [...run('security', ['list-keychains', '-d', 'user']).matchAll(/"([^"]+)"/g)].map(match => match[1])
  try {
    run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', privateKey, '-out', localCertificate, '-days', '3650', '-nodes', '-subj', '/CN=Shitie Local Development Signing', '-addext', 'extendedKeyUsage=codeSigning', '-addext', 'keyUsage=critical,digitalSignature,keyCertSign,cRLSign', '-addext', 'basicConstraints=critical,CA:TRUE'])
    chmodSync(privateKey, 0o600)
    run('openssl', ['pkcs12', '-export', '-legacy', '-inkey', privateKey, '-in', localCertificate, '-out', p12, '-passout', `file:${passwordFile}`])
    chmodSync(p12, 0o600)
    run('security', ['create-keychain', '-p', password, localKeychain], password)
    run('security', ['unlock-keychain', '-p', password, localKeychain], password)
    run('security', ['import', p12, '-k', localKeychain, '-P', password, '-T', '/usr/bin/codesign'], password)
    run('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, localKeychain], password)
    const der = spawnSync('openssl', ['x509', '-in', localCertificate, '-outform', 'DER'])
    if (der.status !== 0) throw new Error('无法读取本地签名证书。')
    const identity = createHash('sha1').update(der.stdout).digest('hex').toUpperCase()
    writeFileSync(identityFile, identity, { mode: 0o600 })
    return identity
  } finally {
    run('security', ['list-keychains', '-d', 'user', '-s', ...original])
    rmSync(privateKey, { force: true })
    rmSync(p12, { force: true })
  }
}

// 信任操作必须由用户明确同意后单独执行，准备证书不会更改系统信任。
export function localSigningIdentity() {
  if (!existsSync(identityFile)) return null
  const identity = readFileSync(identityFile, 'utf8').trim()
  const password = readFileSync(passwordFile, 'utf8')
  run('security', ['unlock-keychain', '-p', password, localKeychain], password)
  const valid = run('security', ['find-identity', '-v', '-p', 'codesigning', localKeychain])
  if (!valid.includes(identity)) throw new Error('已配置的固定签名证书不可用，请检查本地代码签名信任；已中止打包，避免改用临时签名导致授权失效。')
  return identity
}

// codesign 还会检查用户钥匙串搜索列表，签名期间临时加入并在结束后恢复。
export function withLocalSigningKeychain(action) {
  const original = [...run('security', ['list-keychains', '-d', 'user']).matchAll(/"([^"]+)"/g)].map(match => match[1])
  try {
    run('security', ['list-keychains', '-d', 'user', '-s', localKeychain, ...original.filter(path => path !== localKeychain)])
    return action()
  } finally { run('security', ['list-keychains', '-d', 'user', '-s', ...original]) }
}

if (process.argv[1] && dirname(fileURLToPath(import.meta.url)) === dirname(process.argv[1]) && process.argv.includes('--prepare')) {
  console.log(`本地代码签名证书已准备：${prepareLocalSigning()}`)
  console.log(`公开证书：${localCertificate}`)
  console.log('尚未更改系统信任，也未修改任何隐私授权。')
}
