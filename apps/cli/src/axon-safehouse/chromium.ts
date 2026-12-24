/**
 * Chromium startup subset of the vendored chromium-headless/gpu integrations.
 * Only browser rendezvous, fonts, display surfaces and GPU clients are exposed.
 * Do not import the upstream desktop/Apple Events grants or any host profile access.
 */
export const CHROMIUM_RUNTIME_RULES = [
  String.raw`(allow mach-register mach-lookup
    (global-name-regex #"^(org\.chromium\.Chromium|com\.google\.Chrome|com\.google\.chrome\.for\.testing|com\.microsoft\.edgemac)\.MachPortRendezvousServer\.")
    (global-name-regex #"^(org\.chromium|com\.google\.Chrome|com\.google\.chrome\.for\.testing|com\.microsoft\.edgemac)\.crashpad\.child_port_handshake\."))`,
  `(allow mach-lookup
    (global-name "com.apple.windowserver.active")
    (global-name "com.apple.CARenderServer")
    (global-name "com.apple.FontObjectsServer")
    (global-name "com.apple.fonts")
    (global-name "com.apple.MTLCompilerService")
    (global-name "com.apple.SafariPlatformSupport.Helper"))`,
  `(allow iokit-open
    (iokit-user-client-class "IOSurfaceRootUserClient")
    (iokit-user-client-class "AGXDeviceUserClient")
    (iokit-user-client-class "AppleParavirtDeviceUserClient")
    (iokit-user-client-class "RootDomainUserClient")
    (iokit-user-client-class "IOHIDParamUserClient")
    (iokit-user-client-class "AppleNVMeEANUC"))`,
] as const;
