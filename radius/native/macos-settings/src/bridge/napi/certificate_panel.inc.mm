#pragma mark - Show Certificate Panel (N-API)

// Surfaces the standard macOS `SFCertificatePanel` for a TLS chain. The
// main process reads the chain Chromium verified for the tab's committed
// page (`webContents.getCertificate()` in the Electron fork) and passes it
// down here DER-encoded, leaf first, as an array of ArrayBuffers / Buffers. This matches the panel
// the user sees from Safari / Keychain Access when they click the lock
// icon, and reuses Apple's own UI for trust roots, validity, key usage,
// and the Trust / Details disclosure rows.
static napi_value ShowCertificatePanel(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  bool isArray = false;
  napi_is_array(env, argv[0], &isArray);
  if (!isArray) return BoolResult(env, false);

  uint32_t length = 0;
  napi_get_array_length(env, argv[0], &length);
  if (length == 0) return BoolResult(env, false);

  NSMutableArray<id>* certificates = [NSMutableArray arrayWithCapacity:length];
  for (uint32_t i = 0; i < length; i++) {
    napi_value element;
    napi_get_element(env, argv[0], i, &element);

    void* data = nullptr;
    size_t byteLength = 0;
    bool isBuffer = false;
    napi_is_buffer(env, element, &isBuffer);
    if (isBuffer) {
      napi_get_buffer_info(env, element, &data, &byteLength);
    } else {
      bool isTypedArray = false;
      napi_is_typedarray(env, element, &isTypedArray);
      if (isTypedArray) {
        napi_typedarray_type type;
        size_t arrLen = 0;
        napi_value arrayBuffer;
        size_t byteOffset = 0;
        napi_get_typedarray_info(env, element, &type, &arrLen, &data, &arrayBuffer, &byteOffset);
        byteLength = arrLen;
      }
    }
    if (!data || byteLength == 0) continue;

    CFDataRef cfData = CFDataCreate(kCFAllocatorDefault, (const UInt8*)data, (CFIndex)byteLength);
    if (!cfData) continue;
    SecCertificateRef cert = SecCertificateCreateWithData(kCFAllocatorDefault, cfData);
    CFRelease(cfData);
    if (!cert) continue;
    [certificates addObject:(__bridge_transfer id)cert];
  }

  if (certificates.count == 0) return BoolResult(env, false);

  void (^showPanel)(void) = ^{
    SFCertificatePanel* panel = [SFCertificatePanel sharedCertificatePanel];
    NSWindow* parent = [NSApp keyWindow] ?: [NSApp mainWindow];
    if (parent) {
      [panel beginSheetForWindow:parent
                   modalDelegate:nil
                  didEndSelector:nil
                     contextInfo:nullptr
                    certificates:certificates
                       showGroup:YES];
    } else {
      [panel runModalForCertificates:certificates showGroup:YES];
    }
  };

  if ([NSThread isMainThread]) {
    showPanel();
  } else {
    dispatch_async(dispatch_get_main_queue(), showPanel);
  }

  return BoolResult(env, true);
}
