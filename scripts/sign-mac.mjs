import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { localKeychain, localSigningIdentity, withLocalSigningKeychain } from './local-signing.mjs'

// 优先使用用户已信任的固定证书；没有证书时明确使用临时签名。
export default async function signMac(context) {
  if (context.electronPlatformName !== 'darwin') return
  const bundle = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const identity = localSigningIdentity()
  const keychainArguments = identity === null ? [] : ['--keychain', localKeychain]
  console.log(identity === null ? '使用临时签名；更新后可能需要重新授权。' : '使用固定本地证书签名，保持跨版本应用身份。')
  const sign = () => {
    // Swift 翻译库放在 Resources，先单独签名再封装 App 的资源清单。
    execFileSync('codesign', ['--force', ...keychainArguments, '--sign', identity ?? '-', '--timestamp=none', join(bundle, 'Contents/Resources/bin/translation-service.dylib')], { stdio: 'inherit' })
    execFileSync('codesign', ['--force', '--deep', ...keychainArguments, '--sign', identity ?? '-', '--timestamp=none', bundle], { stdio: 'inherit' })
  }
  if (identity === null) sign()
  else withLocalSigningKeychain(sign)
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', bundle], { stdio: 'inherit' })
}
