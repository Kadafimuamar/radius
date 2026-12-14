// Real AppKit implementation, hidden unordered window; no Electron, input,
// updater, filesystem persistence, or live app is involved.
#import "../src/worktree_delete_dialog_bridge.mm"

static void Check(BOOL ok, NSString* message) {
  if (!ok) {
    NSLog(@"FAIL: %@", message);
    exit(1);
  }
}

int main() {
  @autoreleasepool {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    // Shared callers keep their disabled styling until explicitly refreshed.
    BSWorktreeDialogButton* generic = [[BSWorktreeDialogButton alloc] initWithFrame:NSMakeRect(0, 0, 200, 32)];
    generic.normalFill = NSColor.blueColor;
    generic.enabled = NO;
    generic.normalFill = NSColor.redColor;
    generic.hoverFill = NSColor.yellowColor;
    generic.hovering = YES;
    generic.labelText = @"Disabled";
    generic.shortcutText = @"↵";
    [generic updateAppearance];
    Check(CGColorEqualToColor(generic.layer.backgroundColor, NSColor.blueColor.CGColor), @"Generic disabled-style policy unchanged");
    [generic updateAppearanceIncludingDisabled];
    Check(CGColorEqualToColor(generic.layer.backgroundColor, NSColor.redColor.CGColor), @"Explicit disabled refresh ignores stale hover");
    Check(generic.attributedTitle.length == 0, @"Explicit refresh clears native title for custom drawing");
    for (NSString* appearance in @[ @"light", @"dark" ]) {
      NSWindow* window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1200, 800)
                                                     styleMask:NSWindowStyleMaskTitled
                                                       backing:NSBackingStoreBuffered
                                                         defer:NO];
      window.releasedWhenClosed = NO;
      NSButton* original = [NSButton buttonWithTitle:@"Original focus" target:nil action:nil];
      [window.contentView addSubview:original];
      [window makeFirstResponder:original];
      NSMutableDictionary* payload = [@{
        @"persistentActions" : @YES,
        @"stableRestartPresentation" : @YES,
        @"title" : @"Restart Radius to update?",
        @"detail" : @"Restarting will stop running tasks. Your saved workspace will reopen. Unsaved changes may be lost, and private tabs won’t be restored.",
        @"primaryLabel" : @"Restart Radius",
        @"cancelLabel" : @"Cancel",
        @"defaultAction" : @"primary",
        @"actionRevision" : @1,
        @"appearance" : appearance,
        @"dismissesOnOutsideClick" : @NO,
        @"trapsFocus" : @YES
      } mutableCopy];
      Check(ShowDialogImpl(@"test", window.contentView, payload, nullptr, nullptr), @"Native overlay attaches");
      BSWorktreeDeleteDialogSession* session = WorktreeDialogSessions()[@"test"];
      NSView* card = session.overlayView.cardView;
      NSButton* primary = session.primaryButton;
      NSButton* cancel = session.restartCancel;
      NSTextField* title = session.restartTitle;
      NSRect cardFrame = card.frame, primaryFrame = primary.frame, cancelFrame = cancel.frame;
      Check(primaryFrame.size.width == DialogActionButtonWidth(@"Restart Radius", NSFontWeightSemibold, @"↵", NO, 96.0), @"Primary button fits its label and Return shortcut");
      Check(cancelFrame.size.width == DialogActionButtonWidth(@"Cancel", NSFontWeightMedium, @"esc", YES, 110.0), @"Cancel fits its label and shortcut badge");
      Check(session.defaultButton == primary, @"Return defaults to Restart Radius");
      Check(primaryFrame.size.width < 160.0 && cancelFrame.size.width < 160.0, @"Restart buttons remain compact");
      Check(NSMaxX(primaryFrame) == cardFrame.size.width - RadiusDialogStyle::padding, @"Action row is right aligned");
      Check(NSMinX(primaryFrame) - NSMaxX(cancelFrame) == 12.0, @"Action gap is preserved");
      Check(NSMinX(cancelFrame) > RadiusDialogStyle::padding, @"Buttons do not span the card width");
      NSScrollView* detailScroll = session.restartDetailScroll;
      Check(cardFrame.size.height <= 210.0, @"Actual restart warning is compact, not a fixed-height status panel");
      Check(detailScroll.frame.size.height >= TextHeight(session.restartDetail.stringValue,
                                                session.restartDetail.font, session.restartDetail.frame.size.width),
        @"Warning fits at its actual scroll-document width");
      Check(NSMinY(primaryFrame) - NSMaxY(detailScroll.frame) == 20.0, @"Buttons follow warning with a compact gap");
      Check(NSMaxY(primaryFrame) <= cardFrame.size.height - RadiusDialogStyle::padding, @"Actions retain bottom padding");
      Check(session.previousFocusView == original, @"Original focus target captured once");
      [window makeFirstResponder:cancel];
      NSInteger revision = 1;
      for (NSString* phase in @[ @"preparing", @"stalled", @"attention", @"preparing", @"approved", @"cancelled", @"failed" ]) {
        const BOOL done = [@[ @"cancelled", @"approved", @"failed" ] containsObject:phase];
        const BOOL enabled = ![@[ @"preparing", @"approved" ] containsObject:phase];
        payload[@"title"] = phase;
        payload[@"detail"] = [phase isEqual:@"stalled"] ? [@"Quentin / Pitt pending. " stringByPaddingToLength:2000 withString:@"Long pending Space. " startingAtIndex:0] : @"Short detail.";
        payload[@"primaryLabel"] = [phase isEqual:@"attention"] ? @"Discard and restart" : @"Wait";
        payload[@"primaryEnabled"] = @(enabled);
        payload[@"primaryKind"] = [phase isEqual:@"attention"] ? @"danger" : @"primary";
        payload[@"defaultAction"] = done ? @"primary" : @"cancel";
        payload[@"actionRevision"] = @(++revision);
        if (done) [payload removeObjectForKey:@"cancelLabel"];
        else payload[@"cancelLabel"] = @"Cancel restart";
        // Mirror the native persistent-action path, not just its pending bit.
        [session beginPersistentAction];
        Check(UpdateDialogImpl(@"test", payload), @"Phase updates");
        Check(session.overlayView.cardView == card && session.primaryButton == primary && session.restartCancel == cancel && session.restartTitle == title, @"Views retained");
        Check(NSEqualRects(cardFrame, card.frame) && NSEqualRects(primaryFrame, primary.frame) && NSEqualRects(cancelFrame, cancel.frame), @"Geometry invariant across phases");
        Check(primary.enabled == enabled && cancel.hidden == done, @"Controls reflect current phase");
        BSWorktreeDialogButton* styled = (BSWorktreeDialogButton*)primary;
        NSColor* expectedFill = !enabled                       ? DisabledPrimaryButtonBackground(session.dark)
                                : [phase isEqual:@"attention"] ? DangerButtonBackground()
                                                               : PrimaryButtonBackground(session.dark);
        Check(CGColorEqualToColor(primary.layer.backgroundColor, expectedFill.CGColor), @"Rendered fill reflects enabled/danger state");
        Check([primary.attributedTitle.string isEqualToString:styled.shortcutText.length ? @"" : styled.labelText], @"Custom shortcut drawing never duplicates the native cell title");
        Check(session.actionRevision == revision && !session.actionPending, @"Action revision renewed");
        Check(session.previousFocusView == original, @"Focus return never overwritten");
        if (!done) Check(window.firstResponder == cancel, @"Cancel focus stays put through progress and stall");
        Check(!window.visible, @"Test never orders a window onscreen");
      }
      Check(session.restartDetailScroll.documentView.frame.size.height >= session.restartDetailScroll.bounds.size.height, @"Bounded scrolling details");
      Check(HideDialogImpl(@"test"), @"Overlay cleanup");
      Check(window.firstResponder == original, @"Original focus restored after dismiss");
      [window close];
    }
  }
  return 0;
}
