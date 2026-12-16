#pragma mark - Show Site Menu (N-API)

// Native NSMenu for the per-tab site / page-info popover anchored to the
// address-bar trigger. The compositor-native `<contentview>` paints over
// any HTML overlay rendered by the host renderer, so the only path that
// reliably draws above the page is a real AppKit menu. The contract:
//
//   input:  { url, host, secure, adsBlocked, autoPip, screenX, screenY }
//   output: { action: <token> | null }
//
// The renderer is responsible for translating the action token back into
// `cv.*` namespace calls (cookies/storage/contentSettings/clipboard) so
// the menu stays a thin presentation layer over the real browser state.
static napi_value ShowSiteMenu(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  NSString* dataJson = GetStringArgument(env, argv[0]);
  NSDictionary* data = ParseSnapshotJson(dataJson);
  if (!data) {
    napi_value result;
    napi_create_object(env, &result);
    napi_value nullVal;
    napi_get_null(env, &nullVal);
    napi_set_named_property(env, result, "action", nullVal);
    return result;
  }

  __block NSString* resultAction = nil;

  void (^showMenu)(void) = ^{
    SiteMenuHelper* helper = [[SiteMenuHelper alloc] init];

    BOOL secure = [data[@"secure"] boolValue];
    BOOL adsBlocked = [data[@"adsBlocked"] boolValue];
    BOOL autoPip = [data[@"autoPip"] boolValue];
    NSString* host = NativeString(data[@"host"], @"");
    NSDictionary* threatProtection =
      [data[@"threatProtection"] isKindOfClass:[NSDictionary class]]
        ? data[@"threatProtection"]
        : nil;

    NSMenu* menu = [[NSMenu alloc] init];
    menu.autoenablesItems = NO;
    // Compact width — NSMenu will still auto-grow to fit any label that's
    // wider than this floor, so we set a small minimum and rely on shorter
    // copy below to keep the overall surface narrow.
    menu.minimumWidth = 160.0;
    menu.allowsContextMenuPlugIns = NO;
    DisableWritingToolsMenuItems(menu);

    // Helper to add a labeled, action-tagged item with a SF Symbol icon.
    NSMenuItem* (^addItem)(NSString*, NSString*, NSString*, BOOL, BOOL) =
      ^NSMenuItem*(NSString* title, NSString* symbol, NSString* action, BOOL checked, BOOL enabled) {
        NSMenuItem* item = [[NSMenuItem alloc]
          initWithTitle:title
                 action:enabled ? @selector(pickSiteAction:) : nil
          keyEquivalent:@""];
        item.target = enabled ? helper : nil;
        item.enabled = enabled;
        item.state = checked ? NSControlStateValueOn : NSControlStateValueOff;
        if (action) {
          objc_setAssociatedObject(item, kActionPayloadKey, action, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        }
        if (@available(macOS 11.0, *)) {
          if (symbol.length > 0) {
            item.image = [NSImage imageWithSystemSymbolName:symbol
                                   accessibilityDescription:title];
          }
        }
        [menu addItem:item];
        return item;
      };

    // Share ▶ cascading submenu populated from `+[NSSharingService
    // sharingServicesForItems:]`. We deliberately use the legacy enumerator
    // (still functional, just deprecated in macOS 13) instead of
    // `NSSharingServicePicker`'s `standardShareMenuItem`: the picker
    // presents a centred popover-style list when activated, but we want the
    // standard right-cascading NSMenu submenu UX (Safari / Arc / native menu
    // bar). Suppress the deprecation warning locally — there's no
    // non-deprecated API that returns the populated submenu directly.
    NSURL* shareURL = nil;
    NSString* urlString = NativeString(data[@"url"], @"");
    if (urlString.length > 0) {
      shareURL = [NSURL URLWithString:urlString];
    }
    helper.shareItems = shareURL ? @[ shareURL ] : @[];

    NSArray<NSSharingService*>* shareServices = @[];
    if (shareURL) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
      shareServices = [NSSharingService sharingServicesForItems:@[ shareURL ]];
#pragma clang diagnostic pop
    }

    NSMenuItem* shareItem = [[NSMenuItem alloc]
      initWithTitle:@"Share"
             action:nil
      keyEquivalent:@""];
    if (@available(macOS 11.0, *)) {
      shareItem.image = [NSImage imageWithSystemSymbolName:@"square.and.arrow.up"
                                  accessibilityDescription:@"Share"];
    }
    if (shareServices.count > 0) {
      NSMenu* shareSubmenu = [[NSMenu alloc] init];
      shareSubmenu.autoenablesItems = NO;
      shareSubmenu.minimumWidth = 160.0;
      DisableWritingToolsMenuItems(shareSubmenu);
      for (NSSharingService* service in shareServices) {
        NSMenuItem* serviceItem = [[NSMenuItem alloc]
          initWithTitle:service.title
                 action:@selector(performShareService:)
          keyEquivalent:@""];
        serviceItem.target = helper;
        serviceItem.image = service.image;
        objc_setAssociatedObject(serviceItem, kActionPayloadKey, service, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        [shareSubmenu addItem:serviceItem];
      }
      shareItem.submenu = shareSubmenu;
      shareItem.enabled = YES;
    } else {
      // No sharing services available (e.g. about:blank). Leave the row
      // visible but disabled so the menu shape stays predictable.
      shareItem.enabled = NO;
    }
    [menu addItem:shareItem];

    addItem(@"Copy Link", @"link", @"copy-link", NO, YES);
    [menu addItem:[NSMenuItem separatorItem]];

    addItem(@"Block Ads & Trackers", @"hand.raised", @"toggle-ads", adsBlocked, YES);
    addItem(@"Auto Picture-in-Picture", @"pip.enter", @"toggle-auto-pip", autoPip, YES);
    [menu addItem:[NSMenuItem separatorItem]];

    // Site Settings → submenu.
    NSMenu* siteSubmenu = [[NSMenu alloc] init];
    siteSubmenu.autoenablesItems = NO;
    siteSubmenu.minimumWidth = 140.0;
    DisableWritingToolsMenuItems(siteSubmenu);

    // Submenu items intentionally omit SF Symbol icons — the actions inside
    // Site Settings are short verbs and the parent row already carries the
    // gear context, so leading icons add noise without disambiguating.
    NSMenuItem* clearCacheItem = [[NSMenuItem alloc]
      initWithTitle:@"Clear Cache"
             action:@selector(pickSiteAction:)
      keyEquivalent:@""];
    clearCacheItem.target = helper;
    objc_setAssociatedObject(clearCacheItem, kActionPayloadKey, @"clear-cache", OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [siteSubmenu addItem:clearCacheItem];

    NSMenuItem* clearCookiesItem = [[NSMenuItem alloc]
      initWithTitle:@"Clear Cookies"
             action:@selector(pickSiteAction:)
      keyEquivalent:@""];
    clearCookiesItem.target = helper;
    objc_setAssociatedObject(clearCookiesItem, kActionPayloadKey, @"clear-cookies", OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [siteSubmenu addItem:clearCookiesItem];

    if (threatProtection) {
      [siteSubmenu addItem:[NSMenuItem separatorItem]];

      BOOL threatEnabled = [threatProtection[@"enabled"] boolValue];
      NSInteger threatRuleCount = [threatProtection[@"threatRuleCount"] integerValue];
      NSInteger allowRuleCount = [threatProtection[@"allowRuleCount"] integerValue];
      NSInteger lookalikeTargetCount = [threatProtection[@"lookalikeTargetCount"] integerValue] +
                                       [threatProtection[@"visitedLookalikeTargetCount"] integerValue];
      NSString* protectionTitle = threatEnabled
                                    ? @"Threat Protection On"
                                    : @"Threat Protection Off";
      NSString* detailTitle = [NSString stringWithFormat:@"%ld blocked, %ld allowed, %ld lookalike",
        (long)threatRuleCount,
        (long)allowRuleCount,
        (long)lookalikeTargetCount];

      NSMenuItem* protectionItem = [[NSMenuItem alloc]
        initWithTitle:protectionTitle
               action:nil
        keyEquivalent:@""];
      protectionItem.enabled = NO;
      if (@available(macOS 11.0, *)) {
        protectionItem.image = [NSImage imageWithSystemSymbolName:threatEnabled ? @"shield.fill" : @"shield"
                                         accessibilityDescription:protectionTitle];
      }
      [siteSubmenu addItem:protectionItem];

      NSMenuItem* detailItem = [[NSMenuItem alloc]
        initWithTitle:detailTitle
               action:nil
        keyEquivalent:@""];
      detailItem.enabled = NO;
      [siteSubmenu addItem:detailItem];

      NSMenuItem* threatSettingsItem = [[NSMenuItem alloc]
        initWithTitle:@"Threat Protection Settings\u2026"
               action:@selector(pickSiteAction:)
        keyEquivalent:@""];
      threatSettingsItem.target = helper;
      objc_setAssociatedObject(threatSettingsItem, kActionPayloadKey, @"open-threat-protection-settings", OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      [siteSubmenu addItem:threatSettingsItem];

      NSMenuItem* pruneThreatRulesItem = [[NSMenuItem alloc]
        initWithTitle:@"Prune Expired Rules"
               action:@selector(pickSiteAction:)
        keyEquivalent:@""];
      pruneThreatRulesItem.target = helper;
      objc_setAssociatedObject(pruneThreatRulesItem, kActionPayloadKey, @"prune-expired-threat-rules", OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      [siteSubmenu addItem:pruneThreatRulesItem];
    }

    [siteSubmenu addItem:[NSMenuItem separatorItem]];

    NSMenuItem* advancedItem = [[NSMenuItem alloc]
      initWithTitle:@"Advanced Settings\u2026"
             action:@selector(pickSiteAction:)
      keyEquivalent:@""];
    advancedItem.target = helper;
    objc_setAssociatedObject(advancedItem, kActionPayloadKey, @"open-advanced-settings", OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [siteSubmenu addItem:advancedItem];

    NSMenuItem* siteSettingsItem = [[NSMenuItem alloc]
      initWithTitle:@"Site Settings"
             action:nil
      keyEquivalent:@""];
    siteSettingsItem.submenu = siteSubmenu;
    siteSettingsItem.enabled = YES;
    if (@available(macOS 11.0, *)) {
      siteSettingsItem.image = [NSImage imageWithSystemSymbolName:@"gearshape.2"
                                         accessibilityDescription:@"Site Settings"];
    }
    [menu addItem:siteSettingsItem];

    [menu addItem:[NSMenuItem separatorItem]];

    // Footer keeps the host out of the title — including it forced the menu
    // to ~250pt wide for any non-trivial hostname. The user already sees the
    // host in the address bar; the lock symbol carries the secure/insecure
    // signal. For HTTPS pages the row is enabled and forwards the
    // `show-certificate` action to the renderer, which then asks the main
    // process to read the tab's verified cert chain from the Electron fork
    // and pop `SFCertificatePanel`.
    NSString* connectionLabel = secure ? @"Connection is secure" : @"Connection is not secure";
    NSMenuItem* connectionItem = [[NSMenuItem alloc]
      initWithTitle:connectionLabel
             action:secure ? @selector(pickSiteAction:) : nil
      keyEquivalent:@""];
    connectionItem.target = secure ? helper : nil;
    connectionItem.enabled = secure;
    if (secure) {
      objc_setAssociatedObject(connectionItem, kActionPayloadKey, @"show-certificate", OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    if (@available(macOS 11.0, *)) {
      connectionItem.image = [NSImage
        imageWithSystemSymbolName:secure ? @"lock.fill" : @"lock.open"
         accessibilityDescription:connectionLabel];
    }
    [menu addItem:connectionItem];
    (void)host;

    // Position: client passes screen coordinates pointing at the bottom-edge
    // anchor of the trigger button (Electron coords; origin top-left). We
    // convert to the keyWindow's content-view space the same way
    // `ShowProfileMenu` does so the menu lines up with the trigger even on
    // multi-monitor setups.
    double electronX = [data[@"screenX"] doubleValue];
    double electronY = [data[@"screenY"] doubleValue];
    CGFloat screenHeight = NSScreen.screens.firstObject.frame.size.height;
    NSPoint screenPoint = NSMakePoint(electronX, screenHeight - electronY);

    NSWindow* targetWindow = [NSApp keyWindow];
    NSView* contentView = targetWindow.contentView;
    if (targetWindow && contentView) {
      NSRect windowRect =
        [targetWindow convertRectFromScreen:NSMakeRect(screenPoint.x, screenPoint.y, 1, 1)];
      NSPoint windowPoint = windowRect.origin;
      NSPoint contentPoint = [contentView convertPoint:windowPoint fromView:nil];
      [menu popUpMenuPositioningItem:nil atLocation:contentPoint inView:contentView];
    } else {
      [menu popUpMenuPositioningItem:nil atLocation:screenPoint inView:nil];
    }

    resultAction = helper.selectedAction;
  };

  if ([NSThread isMainThread]) {
    showMenu();
  } else {
    dispatch_sync(dispatch_get_main_queue(), showMenu);
  }

  napi_value result;
  napi_create_object(env, &result);

  napi_value actionVal;
  if (resultAction) {
    napi_create_string_utf8(env, resultAction.UTF8String, NAPI_AUTO_LENGTH, &actionVal);
  } else {
    napi_get_null(env, &actionVal);
  }
  napi_set_named_property(env, result, "action", actionVal);

  return result;
}
