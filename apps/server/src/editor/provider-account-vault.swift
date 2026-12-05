// Run only by the local backend, with macOS Command Line Tools installed. This helper never
// receives OAuth tokens. Its sole output is one raw AES key on the parent's private pipe.
import Foundation
import Security
import Darwin

func stop() -> Never { exit(1) }
var output = stat()
guard fstat(STDOUT_FILENO, &output) == 0,
      [S_IFIFO, S_IFSOCK].contains(output.st_mode & S_IFMT),
      CommandLine.arguments.count == 3 else { stop() }
let mode = CommandLine.arguments[1], host = CommandLine.arguments[2]
guard mode == "read" || mode == "create", host.utf8.count == 45,
      host.range(of: #"^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"#, options: .regularExpression) != nil else { stop() }

// A local, non-synchronizing macOS file keychain: no signing entitlement or iCloud group is
// assumed by an interpreted Swift tool. Never unlock a keychain or prompt on a status read.
guard SecKeychainSetUserInteractionAllowed(false) == errSecSuccess else { stop() }
var keychain: SecKeychain?
guard SecKeychainCopyDefault(&keychain) == errSecSuccess, let local = keychain else { stop() }
let attributes: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "studio.theia.chatgpt-plan.sealing-key.v1",
    kSecAttrAccount as String: host
]
func lookup() -> (OSStatus, Data?) {
    var query = attributes
    query[kSecMatchSearchList as String] = [local]
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    query[kSecReturnData as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    return (status, result as? Data)
}
func emit(_ data: Data?) -> Never {
    guard let data, data.count == 32 else { stop() }
    do { try FileHandle.standardOutput.write(contentsOf: data) } catch { stop() }
    exit(0)
}
let (initial, existing) = lookup()
if initial == errSecSuccess { emit(existing) }
guard mode == "create", initial == errSecItemNotFound else { stop() }
var random = Data(count: 32)
let generated = random.withUnsafeMutableBytes { bytes in SecRandomCopyBytes(kSecRandomDefault, 32, bytes.baseAddress!) }
guard generated == errSecSuccess else { stop() }
var add = attributes
add[kSecUseKeychain as String] = local
add[kSecValueData as String] = random
let added = SecItemAdd(add as CFDictionary, nil)
if added == errSecSuccess { emit(random) }
// Never overwrite another process's winner; a read error is not a missing key.
guard added == errSecDuplicateItem else { stop() }
let (winner, data) = lookup()
guard winner == errSecSuccess else { stop() }
emit(data)
