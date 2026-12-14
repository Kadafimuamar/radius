#import <AppKit/AppKit.h>
#include <node_api.h>
#include <cstring>
#include <mach/mach_time.h>

static NSDictionary* LastMenuReceipt = nil;
static NSDictionary* LastQueuedInputReceipt = nil;
static NSDictionary* LastQueuedShortcutReceipt = nil;
static NSDictionary* LastQueuedClickReceipt = nil;
static NSView* DragSource = nil;
static NSPoint DragPoint;
static __weak NSView* PlannedDragTarget = nil;
static NSPoint PlannedDragPoint;

static NSView* Find(NSView* root, NSString* identifier) {
  if ([root.accessibilityIdentifier isEqualToString:identifier] && !root.isHiddenOrHasHiddenAncestor) return root;
  for (NSView* child in root.subviews) if (NSView* found = Find(child, identifier)) return found;
  return nil;
}
static bool ContainsClass(NSView* view, NSString* name) {
  if ([NSStringFromClass(view.class) isEqualToString:name]) return true;
  for (NSView* child in view.subviews) if (ContainsClass(child, name)) return true;
  return false;
}
static NSView* FindHistoryRow(NSView* root, NSString* title) {
  if (!root.isHiddenOrHasHiddenAncestor && [root.accessibilityIdentifier hasPrefix:@"radius.omnibar.suggestion."] &&
      [root.accessibilityLabel containsString:title]) return root;
  for (NSView* child in root.subviews) if (NSView* found = FindHistoryRow(child, title)) return found;
  return nil;
}
static NSImage* FindImage(NSView* root) {
  if (!root.isHiddenOrHasHiddenAncestor && [root isKindOfClass:NSImageView.class] && ((NSImageView*)root).image)
    return ((NSImageView*)root).image;
  for (NSView* child in root.subviews) if (NSImage* image = FindImage(child)) return image;
  return nil;
}
static NSScrollView* FindScrollView(NSView* root) {
  if ([root isKindOfClass:NSScrollView.class]) return (NSScrollView*)root;
  for (NSView* child in root.subviews) if (NSScrollView* found = FindScrollView(child)) return found;
  return nil;
}
static NSButton* CloseButton(NSView* root) {
  if ([root isKindOfClass:NSButton.class] && [root.accessibilityLabel isEqualToString:@"Close Tab"]) return (NSButton*)root;
  for (NSView* child in root.subviews) if (NSButton* found = CloseButton(child)) return found;
  return nil;
}
static NSButton* LabeledButton(NSView* root, NSString* label) {
  if ([root isKindOfClass:NSButton.class] && [root.accessibilityLabel isEqualToString:label] && !root.isHiddenOrHasHiddenAncestor) return (NSButton*)root;
  for (NSView* child in root.subviews) if (NSButton* found = LabeledButton(child, label)) return found;
  return nil;
}
static NSDictionary* ViewTree(NSView* view, int depth) {
  NSMutableArray* children = [NSMutableArray array];
  if (depth < 12) for (NSView* child in view.subviews) [children addObject:ViewTree(child, depth + 1)];
  return @{ @"class": NSStringFromClass(view.class), @"frame": NSStringFromRect(view.frame),
    @"hidden": @(view.hidden), @"alpha": @(view.alphaValue), @"z": @(view.layer.zPosition),
    @"identifier": view.accessibilityIdentifier ?: @"", @"children": children };
}

static napi_value Run(napi_env env, napi_callback_info info) {
  static bool loggingMenus = false;
  if (!loggingMenus && getenv("RADIUS_HEADLESS_MENU_TRACE")) {
    loggingMenus = true;
    for (NSNotificationName name in @[NSMenuDidBeginTrackingNotification, NSMenuDidEndTrackingNotification]) {
      [NSNotificationCenter.defaultCenter addObserverForName:name object:nil queue:nil usingBlock:^(NSNotification* note) {
        NSMenu* menu = [note.object isKindOfClass:NSMenu.class] ? note.object : nil;
        fprintf(stderr, "[headless-menu-event] %s menu=%p title=%s\n", note.name.UTF8String, menu, menu.title.UTF8String);
      }];
    }
  }
  size_t count = 3, size = 0; napi_value args[3], result;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  void* bytes = nullptr; char operation[32] = {}, value[256] = {};
  if (!getenv("CODEX_VIRTUAL_DISPLAY_ID") || count != 3 ||
    napi_get_buffer_info(env, args[0], &bytes, &size) != napi_ok || size != sizeof(void*)) {
    napi_throw_error(env, nullptr, "Owned virtual-display window required"); return nullptr;
  }
  napi_get_value_string_utf8(env, args[1], operation, sizeof(operation), nullptr);
  napi_get_value_string_utf8(env, args[2], value, sizeof(value), nullptr);
  void* pointer = nullptr; std::memcpy(&pointer, bytes, sizeof(pointer));
  NSWindow* window = [(__bridge NSView*)pointer window];
  const unsigned displayID = (unsigned)strtoul(getenv("CODEX_VIRTUAL_DISPLAY_ID"), nullptr, 10);
  if (!window || [window.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] != displayID ||
      !NSContainsRect(window.screen.frame, window.frame)) {
    napi_throw_error(env, nullptr, "Window is not contained on owned display"); return nullptr;
  }
  NSView* view = Find(window.contentView, [NSString stringWithUTF8String:value]);
  double commandReadyMilliseconds = -1;
  uint64_t inputDispatchMachTicks = 0;
  NSArray* shortcutDispatches = nil;
  if (!strcmp(operation, "history-icon")) {
    NSView* row = FindHistoryRow(window.contentView, [NSString stringWithUTF8String:value]);
    NSImage* image = row ? FindImage(row) : nil;
    NSBitmapImageRep* pixels = image ? [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation] : nil;
    NSColor* color = pixels ? [[pixels colorAtX:pixels.pixelsWide / 2 y:pixels.pixelsHigh / 2]
      colorUsingColorSpace:NSColorSpace.deviceRGBColorSpace] : nil;
    NSDictionary* receipt = @{ @"present": @(row != nil), @"image": @(image != nil),
      @"label": row.accessibilityLabel ?: @"", @"red": @(color ? color.redComponent : -1),
      @"green": @(color ? color.greenComponent : -1), @"blue": @(color ? color.blueComponent : -1) };
    NSData* json = [NSJSONSerialization dataWithJSONObject:receipt options:0 error:nil];
    napi_create_string_utf8(env, (const char*)json.bytes, json.length, &result); return result;
  }
  if (!strcmp(operation, "scrollbar-input")) {
    NSScrollView* scroll = view ? FindScrollView(view) : nil;
    if (!scroll || !scroll.verticalScroller || scroll.documentView.frame.size.height <= scroll.contentView.bounds.size.height) {
      napi_throw_error(env, nullptr, "Visible overflowing native form required"); return nullptr;
    }
    [window.contentView layoutSubtreeIfNeeded];
    [scroll.contentView scrollToPoint:NSMakePoint(0, 30)];
    [scroll reflectScrolledClipView:scroll.contentView];
    [scroll flashScrollers];
    NSScroller* scroller = scroll.verticalScroller;
    NSRect knob = [scroller rectForPart:NSScrollerKnob];
    NSMutableArray* owners = [NSMutableArray array];
    NSMutableArray* receivers = [NSMutableArray array];
    for (NSNumber* x in @[@(NSMinX(knob) + 0.5), @(NSMidX(knob)), @(NSMaxX(knob) - 0.5)]) {
      NSPoint point = [scroller convertPoint:NSMakePoint(x.doubleValue, NSMidY(knob))
        toView:window.contentView.superview];
      NSView* receiver = [window.contentView hitTest:point];
      [owners addObject:@(receiver == scroller || [receiver isDescendantOf:scroller])];
      [receivers addObject:receiver ? NSStringFromClass(receiver.class) : @"none"];
    }
    NSData* json = [NSJSONSerialization dataWithJSONObject:@{
      @"knobWidth": @(knob.size.width), @"knobHeight": @(knob.size.height),
      @"inputOwners": owners, @"scrollOffset": @(scroll.contentView.bounds.origin.y),
      @"rightInset": @(scroll.scrollerInsets.right), @"receivers": receivers,
      @"knobInWindow": NSStringFromRect([scroller convertRect:knob toView:nil]),
      @"formInWindow": NSStringFromRect([view convertRect:view.bounds toView:nil]) } options:0 error:nil];
    napi_create_string_utf8(env, (const char*)json.bytes, json.length, &result); return result;
  }
  if (!strncmp(operation, "rename-", 7)) {
    NSWindow* sheet = window.attachedSheet;
    if (sheet && ([sheet.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] != displayID ||
      !NSContainsRect(sheet.screen.frame, sheet.frame) || sheet.sheetParent != window)) {
      napi_throw_error(env, nullptr, "Rename sheet is not owned and contained on the leased display"); return nullptr;
    }
    NSView* fieldView = sheet ? Find(sheet.contentView, @"radius.rename-group.field") : nil;
    NSTextField* field = [fieldView isKindOfClass:NSTextField.class] ? (NSTextField*)fieldView : nil;
    if (!strcmp(operation, "rename-submit")) {
      NSView* button = sheet ? Find(sheet.contentView, @"radius.rename-group.submit") : nil;
      if (!field || ![button isKindOfClass:NSButton.class] || ![(NSButton*)button isEnabled]) {
        napi_throw_error(env, nullptr, "Native rename field and enabled submit button required"); return nullptr;
      }
      [sheet makeFirstResponder:field]; [field selectText:nil];
      id responder = sheet.firstResponder;
      if (![responder respondsToSelector:@selector(insertText:replacementRange:)]) {
        napi_throw_error(env, nullptr, "Rename sheet has no text-input responder"); return nullptr;
      }
      [responder insertText:[NSString stringWithUTF8String:value] replacementRange:NSMakeRange(NSNotFound, 0)];
      [sheet endEditingFor:nil];
      [(NSButton*)button performClick:nil];
    } else if (strcmp(operation, "rename-inspect")) {
      napi_throw_error(env, nullptr, "Unsupported rename operation"); return nullptr;
    }
    NSData* json = [NSJSONSerialization dataWithJSONObject:@{ @"present": @(field != nil),
      @"value": field.stringValue ?: @"" } options:0 error:nil];
    napi_create_string_utf8(env, (const char*)json.bytes, json.length, &result); return result;
  }
  if (!strncmp(operation, "settings-", 9)) {
    NSWindow* settings = nil;
    for (NSWindow* candidate in NSApp.windows) {
      if (candidate.visible && [NSStringFromClass(candidate.windowController.class) isEqualToString:@"PreferencesWindowController"]) {
        settings = candidate; break;
      }
    }
    if (settings && ([settings.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] != displayID ||
        !NSContainsRect(settings.screen.frame, settings.frame))) {
      napi_throw_error(env, nullptr, "Settings is not contained on owned display"); return nullptr;
    }
    NSDictionary* receipt = @{ @"present": @(settings != nil), @"windowNumber": @(settings.windowNumber),
      @"frame": NSStringFromRect(settings.frame), @"title": settings.title ?: @"",
      @"pane": settings ? [settings.windowController valueForKey:@"selectedPaneId"] ?: @"" : @"",
      @"tree": settings ? ViewTree(settings.contentView, 0) : NSNull.null };
    if (settings && !strcmp(operation, "settings-close")) [settings performClose:nil];
    NSData* json = [NSJSONSerialization dataWithJSONObject:receipt options:0 error:nil];
    napi_create_string_utf8(env, (const char*)json.bytes, json.length, &result); return result;
  }
  if (!strcmp(operation, "command-t") || !strcmp(operation, "command-w") ||
      !strcmp(operation, "command-t-burst") || !strcmp(operation, "command-w-burst")) {
    const bool create = operation[8] == 't';
    const bool burst = strstr(operation, "-burst") != nullptr;
    char* end = nullptr;
    const long commands = burst ? strtol(value, &end, 10) : 1;
    if (commands < 1 || commands > 70 || (burst && (!*value || *end))) {
      napi_throw_error(env, nullptr, "Shortcut count must be an integer from 1 to 70"); return nullptr;
    }
    // This is a deliberate zero-gap stress input, not physical typing cadence.
    // Keep the normal menu/shortcut path and never synthesize global key events.
    [window makeKeyWindow];
    NSMutableArray* dispatched = [NSMutableArray array];
    for (long index = 0; index < commands; ++index) {
      NSString* character = create ? @"t" : @"w";
      NSEvent* command = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
        modifierFlags:NSEventModifierFlagCommand timestamp:NSProcessInfo.processInfo.systemUptime
        windowNumber:window.windowNumber context:nil characters:character charactersIgnoringModifiers:character
        isARepeat:NO keyCode:create ? 17 : 13];
      const uint64_t dispatchedAt = mach_absolute_time();
      const BOOL accepted = [NSApp.mainMenu performKeyEquivalent:command];
      const uint64_t returnedAt = mach_absolute_time();
      [dispatched addObject:@{ @"index": @(index), @"key": character, @"menuAccepted": @(accepted),
        @"inputClock": @"mach_absolute_time",
        @"inputDispatchMachTicks": [NSString stringWithFormat:@"%llu", (unsigned long long)dispatchedAt],
        @"inputReturnMachTicks": [NSString stringWithFormat:@"%llu", (unsigned long long)returnedAt] }];
      if (!accepted) break;
    }
    shortcutDispatches = dispatched;
  } else if (!strcmp(operation, "command-j")) {
    [window makeKeyWindow];
    NSEvent* command = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
      modifierFlags:NSEventModifierFlagCommand timestamp:NSProcessInfo.processInfo.systemUptime
      windowNumber:window.windowNumber context:nil characters:@"j" charactersIgnoringModifiers:@"j"
      isARepeat:NO keyCode:38];
    if (![NSApp.mainMenu performKeyEquivalent:command]) {
      napi_throw_error(env, nullptr, "Native Cmd+J was not accepted"); return nullptr;
    }
  } else if (!strcmp(operation, "command-t-and-type")) {
    [window makeKeyWindow];
    inputDispatchMachTicks = mach_absolute_time();
    const double started = NSProcessInfo.processInfo.systemUptime;
    NSEvent* command = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
      modifierFlags:NSEventModifierFlagCommand timestamp:NSProcessInfo.processInfo.systemUptime
      windowNumber:window.windowNumber context:nil characters:@"t" charactersIgnoringModifiers:@"t"
      isARepeat:NO keyCode:17];
    if (![NSApp.mainMenu performKeyEquivalent:command]) {
      napi_throw_error(env, nullptr, "Native Cmd+T was not accepted"); return nullptr;
    }
    commandReadyMilliseconds = (NSProcessInfo.processInfo.systemUptime - started) * 1000;
    // No wait for the picker or focus: subsequent keys must already have an
    // owner when the shortcut returns, including the first invocation.
    NSString* input = [NSString stringWithUTF8String:value];
    for (NSUInteger index = 0; index < input.length; index++) {
      NSString* character = [input substringWithRange:NSMakeRange(index, 1)];
      NSEvent* key = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
        modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
        context:nil characters:character charactersIgnoringModifiers:character isARepeat:NO keyCode:0];
      [window sendEvent:key];
    }
  } else if (!strcmp(operation, "key-window")) {
    // Key only this already-isolated app window; do not activate the app or
    // synthesize global input. The production menu resolves this native owner.
    [window makeKeyWindow];
  } else if (!strcmp(operation, "local-key")) {
    const bool escape = !strcmp(value, "escape");
    const bool tab = !strcmp(value, "tab");
    if (!escape && !tab && strcmp(value, "enter")) {
      napi_throw_error(env, nullptr, "Unsupported local key"); return nullptr;
    }
    inputDispatchMachTicks = mach_absolute_time();
    NSString* characters = escape ? @"\033" : tab ? @"\t" : @"\r";
    NSEvent* event = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
      modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
      context:nil characters:characters charactersIgnoringModifiers:characters isARepeat:NO keyCode:escape ? 53 : tab ? 48 : 36];
    [window sendEvent:event];
  } else if (!strcmp(operation, "page-split")) {
    NSWindow* popover = nil;
    NSButton* button = nil;
    for (NSWindow* candidate in NSApp.windows) {
      if (!candidate.visible || !Find(candidate.contentView, @"radius.page-actions.quick")) continue;
      popover = candidate; button = LabeledButton(candidate.contentView, @"Split"); break;
    }
    if (!popover || !button || !button.enabled ||
      [popover.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] != displayID ||
      !NSContainsRect(popover.screen.frame, popover.frame) ||
      (popover.parentWindow && popover.parentWindow != window)) {
      napi_throw_error(env, nullptr, "Owned sidebar page-actions split button required"); return nullptr;
    }
    [button performClick:nil];
  } else if (!strcmp(operation, "split-pick")) {
    NSDictionary* request = [NSJSONSerialization JSONObjectWithData:[[NSString stringWithUTF8String:value] dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSString* control = request[@"control"];
    NSString* label = request[@"label"];
    NSView* button = Find(window.contentView, control);
    if (!button || !label.length) { napi_throw_error(env, nullptr, "Owned native split control and label required"); return nullptr; }
    LastMenuReceipt = nil;
    __block id observer = nil;
    observer = [NSNotificationCenter.defaultCenter addObserverForName:NSMenuDidBeginTrackingNotification
      object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification* notification) {
        NSMenu* menu = [notification.object isKindOfClass:NSMenu.class] ? notification.object : nil;
        fprintf(stderr, "[headless-split-menu] title=%s delegate=%s\n", menu.title.UTF8String, NSStringFromClass(menu.delegate.class).UTF8String);
        if (!menu || (! [NSStringFromClass(menu.delegate.class) isEqualToString:@"BSTabSearchMenuHelper"] &&
          ![menu.title isEqualToString:@"Split with tab"])) return;
        [NSNotificationCenter.defaultCenter removeObserver:observer]; observer = nil;
        NSMutableArray* labels = [NSMutableArray array];
        NSInteger index = -1;
        for (NSUInteger i = 0; i < menu.itemArray.count; i++) {
          NSMenuItem* item = menu.itemArray[i];
          [labels addObject:item.title ?: @""];
          if ([item.title isEqualToString:label] && item.enabled && item.action) index = i;
        }
        LastMenuReceipt = @{ @"items": labels, @"selected": index >= 0 ? label : @"", @"nativeSplitPicker": @YES };
        NSTimer* timer = [NSTimer timerWithTimeInterval:0.02 repeats:NO block:^(NSTimer*) {
          if (index >= 0) [menu performActionForItemAtIndex:index];
          // Like the picker's keyboard activation, action dispatch and ending
          // AppKit's tracking loop are distinct when no physical click occurs.
          [menu cancelTrackingWithoutAnimation];
        }];
        [NSRunLoop.mainRunLoop addTimer:timer forMode:NSEventTrackingRunLoopMode];
        [NSRunLoop.mainRunLoop addTimer:timer forMode:NSDefaultRunLoopMode];
      }];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
      if (observer) { [NSNotificationCenter.defaultCenter removeObserver:observer]; observer = nil; }
    });
    if ([control hasPrefix:@"radius.split-header."]) {
      NSPoint point = [button convertPoint:NSMakePoint(NSMidX(button.bounds), NSMidY(button.bounds)) toView:nil];
      NSEvent* event = [NSEvent mouseEventWithType:NSEventTypeRightMouseDown location:point
        modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
        context:nil eventNumber:0 clickCount:1 pressure:1];
      [button rightMouseDown:event];
    } else if ([button isKindOfClass:NSButton.class]) {
      fprintf(stderr, "[headless-split-menu] press class=%s control=%s label=%s\n", NSStringFromClass(button.class).UTF8String, control.UTF8String, label.UTF8String);
      [(NSButton*)button performClick:nil];
      fprintf(stderr, "[headless-split-menu] press returned\n");
    } else {
      NSPoint point = [button convertPoint:NSMakePoint(NSMidX(button.bounds), NSMidY(button.bounds)) toView:nil];
      for (NSNumber* type in @[@(NSEventTypeLeftMouseDown), @(NSEventTypeLeftMouseUp)]) {
        NSEvent* event = [NSEvent mouseEventWithType:(NSEventType)type.unsignedIntegerValue location:point
          modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
          context:nil eventNumber:0 clickCount:1 pressure:1];
        if (event.type == NSEventTypeLeftMouseDown) [button mouseDown:event]; else [button mouseUp:event];
      }
    }
  } else if (!strncmp(operation, "menu-", 5) && strcmp(operation, "menu-result")) {
    if (!view) { napi_throw_error(env, nullptr, "Native menu row not found"); return nullptr; }
    NSString* selected = [NSString stringWithUTF8String:operation + 5];
    NSString* identifier = [@"radius.context-menu.action." stringByAppendingString:selected];
    LastMenuReceipt = nil;
    __block id observer = nil;
    observer = [NSNotificationCenter.defaultCenter addObserverForName:NSMenuDidBeginTrackingNotification
      object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification* notification) {
        NSMenu* menu = [notification.object isKindOfClass:NSMenu.class] ? notification.object : nil;
        if (!menu) return;
        [NSNotificationCenter.defaultCenter removeObserver:observer]; observer = nil;
        NSMutableArray* identifiers = [NSMutableArray array];
        NSInteger index = -1;
        for (NSUInteger i = 0; i < menu.itemArray.count; i++) {
          NSMenuItem* item = menu.itemArray[i];
          if (item.identifier) [identifiers addObject:item.identifier];
          if (([menu.title isEqualToString:@"Tab"] || [menu.title isEqualToString:@"Tab Group"] || [menu.title isEqualToString:@"Project"])
              && [item.identifier isEqualToString:identifier] && item.enabled) index = i;
        }
        LastMenuReceipt = @{ @"items": identifiers, @"selected": index >= 0 ? selected : @"",
          @"title": menu.title ?: @"", @"rowClass": NSStringFromClass(view.class),
          @"rowIdentifier": view.accessibilityIdentifier ?: @"" };
        NSTimer* timer = [NSTimer timerWithTimeInterval:0.02 repeats:NO block:^(NSTimer*) {
          if (index >= 0) [menu performActionForItemAtIndex:index];
          else [menu cancelTrackingWithoutAnimation];
        }];
        [NSRunLoop.mainRunLoop addTimer:timer forMode:NSEventTrackingRunLoopMode];
        [NSRunLoop.mainRunLoop addTimer:timer forMode:NSDefaultRunLoopMode];
      }];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
      if (observer) { [NSNotificationCenter.defaultCenter removeObserver:observer]; observer = nil; }
    });
    NSPoint point = [view convertPoint:NSMakePoint(NSMidX(view.bounds), NSMidY(view.bounds)) toView:nil];
    const bool projectMenu = [view.accessibilityIdentifier hasSuffix:@".project-menu"];
    NSEvent* event = [NSEvent mouseEventWithType:NSEventTypeRightMouseDown location:point
      modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
      context:nil eventNumber:0 clickCount:1 pressure:1];
    // NSButton.mouseDown enters tracking until a queued mouse-up arrives.
    // Invoke its native action without borrowing the user's event queue.
    if (projectMenu && [view isKindOfClass:NSButton.class] && [(NSButton*)view isEnabled]) [(NSButton*)view performClick:nil];
    else [view rightMouseDown:event];
    if (LastMenuReceipt && ![LastMenuReceipt[@"selected"] isEqualToString:selected]) {
      NSData* json = [NSJSONSerialization dataWithJSONObject:LastMenuReceipt options:0 error:nil];
      NSString* message = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
      napi_throw_error(env, nullptr, message.UTF8String); return nullptr;
    }
  } else if (!strcmp(operation, "drag-plan-before") || !strcmp(operation, "drag-plan-after")) {
    if (!view || view.window != window) { napi_throw_error(env, nullptr, "Owned native drop target not found"); return nullptr; }
    const bool before = !strcmp(operation, "drag-plan-before");
    const CGFloat y = NSMidY(view.bounds) + (before == view.isFlipped ? -1 : 1);
    PlannedDragTarget = view;
    PlannedDragPoint = [view convertPoint:NSMakePoint(NSMidX(view.bounds), y) toView:nil];
  } else if (!strcmp(operation, "drag-begin")) {
    if (!view) { napi_throw_error(env, nullptr, "Native drag row not found"); return nullptr; }
    DragSource = view;
    DragPoint = [view convertPoint:NSMakePoint(NSMidX(view.bounds), NSMidY(view.bounds)) toView:nil];
    NSEvent* down = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown location:DragPoint
      modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
      context:nil eventNumber:1 clickCount:1 pressure:1];
    [DragSource mouseDown:down];
    DragPoint.x += 20;
    NSEvent* drag = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDragged location:DragPoint
      modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
      context:nil eventNumber:2 clickCount:1 pressure:1];
    [DragSource mouseDragged:drag];
  } else if (!strcmp(operation, "drag-to-before") || !strcmp(operation, "drag-to-after") ||
             !strcmp(operation, "drag-to-planned") || !strcmp(operation, "drag-drop")) {
    if (!DragSource || DragSource.window != window) {
      napi_throw_error(env, nullptr, "No drag owned by this isolated window"); return nullptr;
    }
    const bool ending = !strcmp(operation, "drag-drop");
    if (!ending) {
      if (!view || view.window != window) { napi_throw_error(env, nullptr, "Owned native drop target not found"); return nullptr; }
      if (!strcmp(operation, "drag-to-planned")) {
        if (view != PlannedDragTarget) { napi_throw_error(env, nullptr, "The planned native target changed"); return nullptr; }
        // Group preview moves neighboring views. Replay the endpoint captured
        // before lift, in the same window coordinates as native canonical hit
        // testing, rather than steering toward that animated preview.
        DragPoint = PlannedDragPoint;
        PlannedDragTarget = nil;
      } else {
        const bool before = !strcmp(operation, "drag-to-before");
        // Pick the requested half without entering an adjacent group's band.
        CGFloat y = NSMidY(view.bounds) + (before == view.isFlipped ? -1 : 1);
        DragPoint = [view convertPoint:NSMakePoint(NSMidX(view.bounds), y) toView:nil];
      }
      if (!NSPointInRect([window convertPointToScreen:DragPoint], window.screen.frame)) {
        napi_throw_error(env, nullptr, "Drop point left the isolated display"); return nullptr;
      }
    }
    NSEvent* event = [NSEvent mouseEventWithType:ending ? NSEventTypeLeftMouseUp : NSEventTypeLeftMouseDragged location:DragPoint
      modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
      context:nil eventNumber:ending ? 4 : 3 clickCount:1 pressure:ending ? 0 : 1];
    if (ending) { [DragSource mouseUp:event]; DragSource = nil; PlannedDragTarget = nil; } else [DragSource mouseDragged:event];
  } else if (!strcmp(operation, "drag-to-point")) {
    if (!DragSource || DragSource.window != window) {
      napi_throw_error(env, nullptr, "No drag owned by this isolated window"); return nullptr;
    }
    NSData* data = [[NSString stringWithUTF8String:value] dataUsingEncoding:NSUTF8StringEncoding];
    id point = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![point isKindOfClass:NSDictionary.class] || ![point[@"x"] isKindOfClass:NSNumber.class] ||
        ![point[@"y"] isKindOfClass:NSNumber.class]) {
      napi_throw_error(env, nullptr, "A window-local drag point is required"); return nullptr;
    }
    DragPoint = NSMakePoint([point[@"x"] doubleValue], [point[@"y"] doubleValue]);
    if (!NSPointInRect([window convertPointToScreen:DragPoint], window.screen.frame)) {
      napi_throw_error(env, nullptr, "Drop point left the isolated display"); return nullptr;
    }
    NSEvent* event = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDragged location:DragPoint
      modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
      context:nil eventNumber:3 clickCount:1 pressure:1];
    [DragSource mouseDragged:event];
  } else if (!strcmp(operation, "drag-out") || !strcmp(operation, "drag-end")) {
    if (!DragSource || DragSource.window != window) {
      napi_throw_error(env, nullptr, "No drag owned by this isolated window"); return nullptr;
    }
    NSPoint outside = NSMakePoint(NSMaxX(window.frame) + 60, NSMidY(window.frame));
    if (!NSPointInRect(outside, window.screen.frame)) {
      napi_throw_error(env, nullptr, "Drag endpoint must remain on the owned display"); return nullptr;
    }
    DragPoint = [window convertPointFromScreen:outside];
    const bool ending = !strcmp(operation, "drag-end");
    NSEvent* event = [NSEvent mouseEventWithType:ending ? NSEventTypeLeftMouseUp : NSEventTypeLeftMouseDragged location:DragPoint
      modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
      context:nil eventNumber:ending ? 4 : 3 clickCount:1 pressure:ending ? 0 : 1];
    if (ending) { [DragSource mouseUp:event]; DragSource = nil; } else [DragSource mouseDragged:event];
  } else if (!strcmp(operation, "hover")) {
    if (!view || view.window != window) { napi_throw_error(env, nullptr, "Owned native hover target not found"); return nullptr; }
    NSPoint point = [view convertPoint:NSMakePoint(NSMidX(view.bounds), NSMidY(view.bounds)) toView:nil];
    NSEvent* event = [NSEvent mouseEventWithType:NSEventTypeMouseMoved location:point
      modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
      context:nil eventNumber:0 clickCount:0 pressure:0];
    [view mouseMoved:event];
  } else if (!strcmp(operation, "click") || !strcmp(operation, "command-click")) {
    if (!view) { napi_throw_error(env, nullptr, "Native control not found"); return nullptr; }
    NSPoint point = [view convertPoint:NSMakePoint(NSMidX(view.bounds), NSMidY(view.bounds)) toView:nil];
    inputDispatchMachTicks = mach_absolute_time();
    for (NSNumber* type in @[@(NSEventTypeLeftMouseDown), @(NSEventTypeLeftMouseUp)]) {
      NSEvent* event = [NSEvent mouseEventWithType:(NSEventType)type.unsignedIntegerValue location:point
        modifierFlags:!strcmp(operation, "command-click") ? NSEventModifierFlagCommand : 0
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
        context:nil eventNumber:0 clickCount:1 pressure:1];
      if (event.type == NSEventTypeLeftMouseDown) [view mouseDown:event]; else [view mouseUp:event];
    }
  } else if (!strcmp(operation, "press")) {
    if (![view isKindOfClass:NSButton.class] || ![(NSButton*)view isEnabled]) {
      napi_throw_error(env, nullptr, "Enabled native button not found"); return nullptr;
    }
    inputDispatchMachTicks = mach_absolute_time();
    [(NSButton*)view performClick:nil];
  } else if (!strcmp(operation, "close")) {
    if (!view) { napi_throw_error(env, nullptr, "Native tab row not found"); return nullptr; }
    [window makeFirstResponder:view];
    NSButton* button = CloseButton(view);
    if (!button || !button.enabled || button.hidden) {
      napi_throw_error(env, nullptr, "Enabled native close button not found"); return nullptr;
    }
    inputDispatchMachTicks = mach_absolute_time();
    [button performClick:nil];
  } else if (!strcmp(operation, "escape")) {
    NSEvent* event = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint modifierFlags:0
      timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber context:nil
      characters:@"\x1b" charactersIgnoringModifiers:@"\x1b" isARepeat:NO keyCode:53];
    [window sendEvent:event];
  } else if (!strcmp(operation, "queue-new-tab-url") || !strcmp(operation, "queue-close-burst")) {
    // Inspector evaluation can interrupt an existing JS model read. Enqueue
    // native work rather than dispatching a menu command inside that read.
    // Each close has its own native callback, with no delay or focus polling.
    const bool create = !strcmp(operation, "queue-new-tab-url");
    char* end = nullptr;
    const long commands = create ? 1 : strtol(value, &end, 10);
    if (commands < 1 || commands > 70 || (!create && (!*value || *end))) {
      napi_throw_error(env, nullptr, "Shortcut count must be an integer from 1 to 70"); return nullptr;
    }
    if (LastQueuedShortcutReceipt && ![LastQueuedShortcutReceipt[@"delivered"] boolValue] &&
        !LastQueuedShortcutReceipt[@"failure"]) {
      napi_throw_error(env, nullptr, "A native shortcut batch is already queued"); return nullptr;
    }
    NSString* text = create ? [NSString stringWithUTF8String:value] : @"";
    __weak NSWindow* target = window;
    NSMutableArray* events = [NSMutableArray array];
    NSMutableDictionary* trace = [@{ @"delivered": @NO, @"requested": @(commands),
      @"shortcutDispatches": events, @"queue": @"native-main" } mutableCopy];
    LastQueuedShortcutReceipt = trace;
    for (long index = 0; index < commands; ++index) dispatch_async(dispatch_get_main_queue(), ^{
      if (trace[@"failure"]) return;
      NSWindow* owner = target;
      if (!owner || [owner.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] != displayID ||
          !NSContainsRect(owner.screen.frame, owner.frame)) {
        trace[@"failure"] = @"Owned window left its display before shortcut delivery"; return;
      }
      [owner makeKeyWindow];
      NSString* character = create ? @"t" : @"w";
      NSEvent* command = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
        modifierFlags:NSEventModifierFlagCommand timestamp:NSProcessInfo.processInfo.systemUptime
        windowNumber:owner.windowNumber context:nil characters:character charactersIgnoringModifiers:character
        isARepeat:NO keyCode:create ? 17 : 13];
      const uint64_t dispatchedAt = mach_absolute_time();
      const BOOL accepted = [NSApp.mainMenu performKeyEquivalent:command];
      NSString* responder = NSStringFromClass(owner.firstResponder.class) ?: @"none";
      if (create && accepted) {
        NSString* submitted = [text stringByAppendingString:@"\r"];
        for (NSUInteger offset = 0; offset < submitted.length; ++offset) {
          NSString* key = [submitted substringWithRange:NSMakeRange(offset, 1)];
          for (NSNumber* type in @[@(NSEventTypeKeyDown), @(NSEventTypeKeyUp)]) {
            NSEvent* event = [NSEvent keyEventWithType:(NSEventType)type.unsignedIntegerValue
              location:NSZeroPoint modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
              windowNumber:owner.windowNumber context:nil characters:key charactersIgnoringModifiers:key
              isARepeat:NO keyCode:offset == text.length ? 36 : 0];
            [owner sendEvent:event];
          }
        }
      }
      [events addObject:@{ @"index": @(index), @"key": character, @"menuAccepted": @(accepted),
        @"responderAfterCommand": responder, @"inputClock": @"mach_absolute_time",
        @"inputDispatchMachTicks": [NSString stringWithFormat:@"%llu", (unsigned long long)dispatchedAt],
        @"inputReturnMachTicks": [NSString stringWithFormat:@"%llu", (unsigned long long)mach_absolute_time()] }];
      if (!accepted) trace[@"failure"] = @"Native shortcut was not accepted";
      else if (events.count == (NSUInteger)commands) trace[@"delivered"] = @YES;
    });
  } else if (!strcmp(operation, "queue-click") || !strcmp(operation, "queue-click-key-text")) {
    // Schedule the pointer event outside inspector evaluation too: a native
    // click may synchronously enter the application's JS model observer.
    const bool withText = !strcmp(operation, "queue-click-key-text");
    NSString* identifier = [NSString stringWithUTF8String:value];
    NSString* text = @"";
    if (withText) {
      id request = [NSJSONSerialization JSONObjectWithData:[identifier dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
      if (![request isKindOfClass:NSDictionary.class] || ![request[@"identifier"] isKindOfClass:NSString.class] ||
          ![request[@"text"] isKindOfClass:NSString.class]) {
        napi_throw_error(env, nullptr, "A control identifier and text are required"); return nullptr;
      }
      identifier = request[@"identifier"]; text = request[@"text"];
    }
    if (LastQueuedClickReceipt && ![LastQueuedClickReceipt[@"delivered"] boolValue] && !LastQueuedClickReceipt[@"failure"]) {
      napi_throw_error(env, nullptr, "A native click is already queued"); return nullptr;
    }
    __weak NSWindow* target = window;
    NSMutableDictionary* trace = [@{ @"delivered": @NO, @"queue": @"native-main", @"inputClock": @"mach_absolute_time" } mutableCopy];
    LastQueuedClickReceipt = trace;
    dispatch_async(dispatch_get_main_queue(), ^{
      NSWindow* owner = target;
      NSView* control = owner ? Find(owner.contentView, identifier) : nil;
      if (!owner || !control || control.window != owner ||
          [owner.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] != displayID ||
          !NSContainsRect(owner.screen.frame, owner.frame)) {
        trace[@"failure"] = @"Owned click target left its isolated display"; return;
      }
      NSPoint point = [control convertPoint:NSMakePoint(NSMidX(control.bounds), NSMidY(control.bounds)) toView:nil];
      trace[@"inputDispatchMachTicks"] = [NSString stringWithFormat:@"%llu", (unsigned long long)mach_absolute_time()];
      for (NSNumber* type in @[@(NSEventTypeLeftMouseDown), @(NSEventTypeLeftMouseUp)]) {
        NSEvent* event = [NSEvent mouseEventWithType:(NSEventType)type.unsignedIntegerValue location:point
          modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:owner.windowNumber
          context:nil eventNumber:0 clickCount:1 pressure:1];
        if (event.type == NSEventTypeLeftMouseDown) [control mouseDown:event]; else [control mouseUp:event];
      }
      trace[@"inputReturnMachTicks"] = [NSString stringWithFormat:@"%llu", (unsigned long long)mach_absolute_time()];
      if (!withText) { trace[@"delivered"] = @YES; return; }
      // Next native input turn, with no delay, focus polling or responder repair.
      dispatch_async(dispatch_get_main_queue(), ^{
        NSWindow* inputOwner = target;
        if (!inputOwner || [inputOwner.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] != displayID ||
            !NSContainsRect(inputOwner.screen.frame, inputOwner.frame)) {
          trace[@"failure"] = @"Owned window left its display before queued typing"; return;
        }
        trace[@"responderAtDelivery"] = NSStringFromClass(inputOwner.firstResponder.class) ?: @"none";
        for (NSUInteger index = 0; index < text.length; index++) {
          NSString* character = [text substringWithRange:NSMakeRange(index, 1)];
          for (NSNumber* type in @[@(NSEventTypeKeyDown), @(NSEventTypeKeyUp)]) {
            NSEvent* event = [NSEvent keyEventWithType:(NSEventType)type.unsignedIntegerValue
              location:NSZeroPoint modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
              windowNumber:inputOwner.windowNumber context:nil characters:character
              charactersIgnoringModifiers:character isARepeat:NO keyCode:0];
            [inputOwner sendEvent:event];
          }
        }
        trace[@"delivered"] = @YES;
      });
    });
  } else if (!strcmp(operation, "queue-key-text")) {
    // Deliver real app-local key events on the next main-queue turn. Do not
    // poll focus, insertText directly, activate the app or repair its responder.
    NSString* text = [NSString stringWithUTF8String:value];
    __weak NSWindow* target = window;
    LastQueuedInputReceipt = @{ @"queuedAt": @(NSProcessInfo.processInfo.systemUptime), @"delivered": @NO };
    dispatch_async(dispatch_get_main_queue(), ^{
      NSWindow* owner = target;
      if (!owner || [owner.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue] != displayID ||
          !NSContainsRect(owner.screen.frame, owner.frame)) {
        LastQueuedInputReceipt = @{ @"delivered": @NO, @"failure": @"Owned window left its display before key delivery" };
        return;
      }
      const double started = NSProcessInfo.processInfo.systemUptime;
      NSString* responder = NSStringFromClass(owner.firstResponder.class) ?: @"none";
      for (NSUInteger index = 0; index < text.length; index++) {
        NSString* character = [text substringWithRange:NSMakeRange(index, 1)];
        for (NSNumber* type in @[@(NSEventTypeKeyDown), @(NSEventTypeKeyUp)]) {
          NSEvent* event = [NSEvent keyEventWithType:(NSEventType)type.unsignedIntegerValue
            location:NSZeroPoint modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
            windowNumber:owner.windowNumber context:nil characters:character
            charactersIgnoringModifiers:character isARepeat:NO keyCode:0];
          [owner sendEvent:event];
        }
      }
      LastQueuedInputReceipt = @{ @"delivered": @YES, @"startedAt": @(started),
        @"finishedAt": @(NSProcessInfo.processInfo.systemUptime), @"responderAtDelivery": responder };
    });
  } else if (!strcmp(operation, "type")) {
    id responder = window.firstResponder;
    if (![responder respondsToSelector:@selector(insertText:replacementRange:)]) {
      napi_throw_error(env, nullptr, "Native page does not own a text-input responder"); return nullptr;
    }
    [responder insertText:[NSString stringWithUTF8String:value] replacementRange:NSMakeRange(NSNotFound, 0)];
  }
  NSMutableDictionary* receipt = [@{ @"uptime": @(NSProcessInfo.processInfo.systemUptime),
    @"present": @(view != nil), @"windowNumber": @(window.windowNumber),
    @"keyWindow": @(window.keyWindow), @"appActive": @(NSApp.active),
    @"value": [view.accessibilityValue isKindOfClass:NSString.class] ? view.accessibilityValue : @"",
    @"label": view.accessibilityLabel ?: @"",
    @"enabled": @([view isKindOfClass:NSControl.class] && [(NSControl*)view isEnabled]),
    @"canType": @([window.firstResponder respondsToSelector:@selector(insertText:replacementRange:)]),
    @"responder": NSStringFromClass(window.firstResponder.class) ?: @"none" } mutableCopy];
  if (commandReadyMilliseconds >= 0) receipt[@"commandMilliseconds"] = @(commandReadyMilliseconds);
  if (shortcutDispatches) receipt[@"shortcutDispatches"] = shortcutDispatches;
  if (inputDispatchMachTicks) {
    receipt[@"inputDispatchMachTicks"] = [NSString stringWithFormat:@"%llu", (unsigned long long)inputDispatchMachTicks];
    receipt[@"inputReturnMachTicks"] = [NSString stringWithFormat:@"%llu", (unsigned long long)mach_absolute_time()];
    receipt[@"inputClock"] = @"mach_absolute_time";
  }
  if (!strcmp(operation, "tree")) {
    receipt[@"tree"] = ViewTree(window.contentView, 0);
    NSMutableArray* children = [NSMutableArray array];
    for (NSWindow* child in window.childWindows) [children addObject:@{ @"id": @(child.windowNumber),
      @"frame": NSStringFromRect(child.frame), @"visible": @(child.visible), @"alpha": @(child.alphaValue) }];
    receipt[@"childWindows"] = children;
  }
  if (!strcmp(operation, "inspect") && view) {
    NSRect frame = [view convertRect:view.bounds toView:nil];
    NSPoint center = [view convertPoint:NSMakePoint(NSMidX(view.bounds), NSMidY(view.bounds))
      toView:window.contentView.superview];
    NSView* receiver = [window.contentView hitTest:center];
    receipt[@"hittable"] = @(receiver == view || [receiver isDescendantOf:view]);
    receipt[@"frameInWindow"] = @{ @"x": @(frame.origin.x), @"y": @(frame.origin.y),
      @"width": @(frame.size.width), @"height": @(frame.size.height) };
    receipt[@"visibleWidth"] = @(view.visibleRect.size.width);
    receipt[@"editing"] = @([view isKindOfClass:NSTextField.class] &&
      [(NSTextField*)view currentEditor] != nil && [(NSTextField*)view currentEditor] == window.firstResponder);
  }
  if (!strncmp(operation, "drag-", 5)) {
    receipt[@"dragPoint"] = NSStringFromPoint(DragPoint);
    receipt[@"viewFrame"] = view ? NSStringFromRect([view convertRect:view.bounds toView:nil]) : @"";
    receipt[@"viewFlipped"] = @(view.isFlipped);
    receipt[@"viewClass"] = view ? NSStringFromClass(view.class) : @"";
    if (!strncmp(operation, "drag-plan-", 10)) receipt[@"plannedDragPoint"] = NSStringFromPoint(PlannedDragPoint);
  }
  if (!strcmp(operation, "menu-result")) receipt[@"menu"] = LastMenuReceipt ?: NSNull.null;
  if (!strcmp(operation, "queued-input-result")) receipt[@"input"] = LastQueuedInputReceipt ?: NSNull.null;
  if (!strcmp(operation, "queued-shortcut-result")) receipt[@"input"] = LastQueuedShortcutReceipt ?: NSNull.null;
  if (!strcmp(operation, "queued-click-result")) receipt[@"input"] = LastQueuedClickReceipt ?: NSNull.null;
  if (!strcmp(operation, "drag-preview")) {
    bool visible = false;
    for (NSWindow* candidate in NSApp.windows) if (candidate.visible &&
        ContainsClass(candidate.contentView, @"BSTabTearOutPreviewView")) visible = true;
    receipt[@"visible"] = @(visible);
  }
  NSData* json = [NSJSONSerialization dataWithJSONObject:receipt options:0 error:nil];
  napi_create_string_utf8(env, (const char*)json.bytes, json.length, &result); return result;
}
static napi_value Init(napi_env env, napi_value exports) {
  napi_value function; napi_create_function(env, "run", NAPI_AUTO_LENGTH, Run, nullptr, &function);
  napi_set_named_property(env, exports, "run", function); return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
